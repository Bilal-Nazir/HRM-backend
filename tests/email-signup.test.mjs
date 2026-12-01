import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = ts.transpileModule(
  readFileSync(new URL("../src/AuthModule/controllers/EmailSignupController.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText;
const require = createRequire(import.meta.url);

function fixture(configured = true) {
  const state = new Map(), accounts = new Map(), mail = [];
  const redis = {
    async set(key, value, options) {
      if (options.NX && state.has(key)) return null;
      state.set(key, value);
      return "OK";
    },
    async get(key) { return state.get(key); },
    async getDel(key) {
      const value = state.get(key);
      state.delete(key);
      return value;
    },
    async eval(script, { keys: [challengeKey, tokenKey], arguments: [digest, email, lifetime] }) {
      assert.match(script, /challenge.attempts >= 5/);
      assert.equal(lifetime, "600");
      const stored = state.get(challengeKey);
      if (!stored) return 0;
      const record = JSON.parse(stored);
      if (record.digest === digest) {
        state.delete(challengeKey);
        state.set(tokenKey, email);
        return 1;
      }
      if (++record.attempts >= 5) state.delete(challengeKey);
      else state.set(challengeKey, JSON.stringify(record));
      return 0;
    },
  };
  class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const modules = {
    "../../common/config": { __esModule: true, default: { jwt: { secret: "test-only-secret", sessionPrefix: "test" } } },
    "../../node-base/baseClasses/Redis": { Database: { client: redis } },
    "../../node-base/utils": { HttpException: HttpError, ConflictException: Error, ValidationException: Error, sendResponseObject: ({ data }) => data },
    "../../TenantModule/controllers/CompanyController": { async sendCompanySession(_, __, account, companyId, status) {
      return { loginId: account.loginId, companyId, status };
    } },
    "../utils/password": { hashPassword: async () => "hashed-password" },
    "../models/User": { __esModule: true, default: {
      exists: async ({ $or }) => $or.some(({ email }) => accounts.has(email)),
      async create(account) { accounts.set(account.email, account); return account; },
    } },
  };
  const context = {
    exports: {},
    process: { env: configured ? { RESEND_API_KEY: "test-mail-key", SIGNUP_FROM_EMAIL: "onboarding@example.test" } : {} },
    Buffer,
    AbortSignal,
    fetch: async (url, request) => {
      assert.equal(url, "https://api.resend.com/emails");
      mail.push(JSON.parse(request.body));
      return { ok: true };
    },
    require: (path) => modules[path] || require(path),
  };
  runInNewContext(source, context);
  const call = (method, body) => context.exports[method]({ body }, { set() {} });
  return { call, state, accounts, mail };
}

const email = "owner@example.test";
const password = "A sample password only";
const deliveredCode = (mail) => mail[0].text.match(/\b(\d{6})\b/)[1];

test("email signup verifies the delivered code once, then creates a password account outside any company", async () => {
  const { call, state, accounts, mail } = fixture();
  const response = await call("requestSignupCode", { email: " Owner@Example.test " });
  assert.equal(response.resendAfterSeconds, 60);
  assert.deepEqual(mail[0].to, [email]);
  const code = deliveredCode(mail);
  const challenge = JSON.parse([...state.entries()].find(([key]) => key.includes(":code:"))[1]);
  assert.notEqual(challenge.digest, code);
  await assert.rejects(call("requestSignupCode", { email }), { status: 429 });
  assert.equal(accounts.size, 0);

  const { token } = await call("verifySignupCode", { email, code });
  await assert.rejects(call("verifySignupCode", { email, code }), /incorrect or expired/);
  await assert.rejects(call("completeEmailSignup", { token, name: "Owner", password: "short" }), /12 characters/);
  const result = await call("completeEmailSignup", { token, name: "Owner", password });
  assert.equal(result.status, 201);
  assert.equal(result.loginId, email);
  assert.equal(result.companyId, undefined);
  assert.equal(accounts.get(email).passwordHash, "hashed-password");
  assert.equal(accounts.get(email).isPlatformAdmin, undefined);
  await assert.rejects(call("completeEmailSignup", { token, name: "Owner", password }), /expired/);
});

test("verification stops after five wrong guesses and existing accounts receive no signup code", async () => {
  const { call, accounts, mail } = fixture();
  const registered = "registered@example.test";
  accounts.set(registered, { email: registered });
  assert.equal((await call("requestSignupCode", { email: registered })).resendAfterSeconds, 60);
  assert.equal(mail.length, 0);

  await call("requestSignupCode", { email });
  const code = deliveredCode(mail);
  const wrong = code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) await assert.rejects(call("verifySignupCode", { email, code: wrong }), /incorrect or expired/);
  await assert.rejects(call("verifySignupCode", { email, code }), /incorrect or expired/);
  assert.equal(accounts.size, 1);
});

test("email signup reports an unavailable sender without creating a challenge", async () => {
  const { call, state, mail } = fixture(false);
  await assert.rejects(call("requestSignupCode", { email }), { status: 503 });
  assert.equal(mail.length, 0);
  assert.equal(state.size, 0);
});
