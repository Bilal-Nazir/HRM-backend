import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const compile = (path) => ts.transpileModule(
  readFileSync(new URL("../src/" + path, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText;

function loadCompanySetup() {
  const companies = [];
  const audit = [];
  const membership = [];
  const organizations = {
    exists: async (filter) => companies.some(record => record.ownerUserId === filter.ownerUserId && record.status === filter.status),
    findOne: async (filter) => companies.find((record) =>
      record.ownerUserId === filter.ownerUserId && record.setupRequestId === filter.setupRequestId),
    create: async (data) => {
      if (companies.some((item) => item.slug === data.slug ||
        (data.setupRequestId && item.setupRequestId === data.setupRequestId && item.ownerUserId === data.ownerUserId))) {
        throw Object.assign(new Error("Duplicate key"), { code: 11000 });
      }
      const company = { ...data, id: String(companies.length + 1), async save() {} };
      companies.push(company);
      return company;
    },
  };
  const utils = {
    ValidationException: Error, ConflictException: Error,
    sendResponseObject: ({ data }) => data,
  };
  const profileScope = { exports: {}, URL, require: () => utils };
  runInNewContext(compile("OrganizationModule/utils/companyProfile.ts"), profileScope);
  const models = {
    User: { findById: async (id) => ({ id, email: "owner@example.test" }), updateOne: async () => {} },
    Organization: organizations,
    Role: { insertMany: async () => {} },
    CompanyMembership: { create: async (row) => membership.push(row), exists: async () => false },
  };
  const scope = { exports: {}, require(path) {
    if (path.endsWith("/utils")) return utils;
    if (path.endsWith("/utils/companyProfile")) return profileScope.exports;
    if (path.endsWith("/utils/session")) return { generateSessionTokens: async () => ({}), revokeSession: async () => {} };
    if (path.endsWith("/services/companyContext")) return {
      resolveCompanyContext: async (_, organizationId) => ({ organizationId }),
      sessionProfile: (_, auth) => auth,
    };
    if (path.endsWith("/scripts/createDefaultLeaveTypesScript")) return { ensureDefaultLeaveTypes: async () => {} };
    if (path.endsWith("/utils/permissions")) return { defaultRoles: { employee: [], manager: [] } };
    if (path.endsWith("/utils/audit")) return { writeAudit: async (record) => audit.push(record) };
    if (path.includes("/models/")) return { __esModule: true, default: models[path.split("/").at(-1)] || {} };
    return require(path);
  } };
  runInNewContext(compile("TenantModule/controllers/CompanyController.ts"), scope);
  const create = (body, userId = "owner") => scope.exports.createCompany(
    { body, auth: { userId }, headers: {} }, { set() {} },
  );
  return { create, companies, audit, membership };
}

test("company setup generates a unique ID, persists company details, and reuses a completed request", async () => {
  const { create, companies, membership, audit } = loadCompanySetup();
  const profile = {
    name: "Royal Developer Ltd", country: "pk", timezone: "Asia/Karachi", industry: "construction",
    teamSize: "2-10", phone: "+92 300 1234567", website: "https://example.com",
    setupRequestId: "c0b839a2-6003-4e60-a100-a3a4f7b41925",
  };
  const first = await create(profile);
  assert.equal(companies[0].slug, "royal-developer");
  assert.equal(companies[0].industry, "construction");
  assert.equal(companies[0].country, "PK");
  assert.equal(companies[0].teamSize, "2-10");
  assert.equal(companies[0].phone, "+92 300 1234567");
  assert.equal(companies[0].website, "https://example.com/");
  assert.equal(companies[0].status, "active");
  assert.equal((await create(profile)).user.organizationId, first.user.organizationId);
  await create(profile, "another-owner");
  assert.equal(companies[1].slug, "royal-developer-2");
  assert.equal(membership.length, 2);
  assert.equal(audit.length, 2);
});

test("profile validation rejects unsupported values and retains legacy explicit slugs", async () => {
  const { create, companies } = loadCompanySetup();
  for (const [field, value] of [["country", "ZZ"], ["phone", "123"], ["website", "javascript:invalid"], ["teamSize", "10000"], ["industry", "custom"]]) {
    await assert.rejects(create({ name: "Example company", [field]: value }));
  }
  assert.equal(companies.length, 0);
  await create({ name: "Example company", slug: "legacy-id" });
  assert.equal(companies[0].slug, "legacy-id");
});
