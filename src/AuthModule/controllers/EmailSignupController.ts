import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import type { Request, Response } from "express";
import config from "../../common/config";
import { Database as Redis } from "../../node-base/baseClasses/Redis";
import { ConflictException, HttpException, sendResponseObject, ValidationException } from "../../node-base/utils";
import { sendCompanySession } from "../../TenantModule/controllers/CompanyController";
import UserModel from "../models/User";
import { hashPassword } from "../utils/password";

const codeLifetime = 600;
const resendDelay = 60;
const signupKey = (value: string) => `${config.jwt.sessionPrefix}:signup:${value}`;
const emailKey = (email: string) => createHash("sha256").update(email).digest("hex");
const accountUsingEmail = (email: string) => UserModel.exists({
  $or: [{ email }, { loginId: email }, { legacyLoginIds: email }],
});
const codeDigest = (email: string, code: string) =>
  createHmac("sha256", config.jwt.secret).update(`email-signup:${email}:${code}`).digest("hex");

function readEmail(value: unknown) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new ValidationException("Enter a valid work email address.");
  return email;
}

async function sendCode(email: string, code: string, apiKey: string, from: string) {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [email],
        subject: "Your BeMyAdmin verification code",
        text: `Your BeMyAdmin verification code is ${code}. It expires in 10 minutes. If you didn’t request this code, you can ignore this email.`,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error("Email delivery request failed");
  } catch {
    throw new HttpException(503, "We couldn’t send the email right now. Wait a minute and try again.");
  }
}

export async function requestSignupCode(req: Request, res: Response) {
  const email = readEmail(req.body.email);
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const sender = process.env.SIGNUP_FROM_EMAIL?.trim();
  if (!apiKey || !sender) {
    throw new HttpException(503, "Email signup is temporarily unavailable. You can also continue with Google.");
  }

  const key = emailKey(email);
  const reserved = await Redis.client.set(signupKey(`resend:${key}`), "1", { NX: true, EX: resendDelay });
  if (!reserved) throw new HttpException(429, "Wait a minute before requesting another code.");

  // Return the same response for existing addresses without sending them signup email.
  if (!(await accountUsingEmail(email))) {
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    await Redis.client.set(signupKey(`code:${key}`), JSON.stringify({ digest: codeDigest(email, code), attempts: 0 }), { EX: codeLifetime });
    await sendCode(email, code, apiKey, sender);
  }

  res.set("Cache-Control", "no-store");
  return sendResponseObject({ res, data: { resendAfterSeconds: resendDelay } });
}

// Check, consume and count attempts in one operation across all server instances.
const verifyCode = `
local stored = redis.call("GET", KEYS[1])
if not stored then return 0 end
local challenge = cjson.decode(stored)
if challenge.digest == ARGV[1] then
  redis.call("DEL", KEYS[1])
  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
  return 1
end
challenge.attempts = challenge.attempts + 1
if challenge.attempts >= 5 then
  redis.call("DEL", KEYS[1])
else
  redis.call("SET", KEYS[1], cjson.encode(challenge), "KEEPTTL")
end
return 0
`;

export async function verifySignupCode(req: Request, res: Response) {
  const email = readEmail(req.body.email);
  const code = req.body.code;
  if (typeof code !== "string" || !/^\d{6}$/.test(code))
    throw new ValidationException("Enter the six-digit verification code.");

  const token = randomBytes(32).toString("hex");
  const verified = await Redis.client.eval(verifyCode, {
    keys: [signupKey(`code:${emailKey(email)}`), signupKey(`verified:${emailKey(token)}`)],
    arguments: [codeDigest(email, code), email, String(codeLifetime)],
  });
  if (verified !== 1) throw new ValidationException("That code is incorrect or expired. Request a new code if needed.");

  res.set("Cache-Control", "no-store");
  return sendResponseObject({ res, data: { token } });
}

export async function completeEmailSignup(req: Request, res: Response) {
  const { token, password } = req.body;
  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 128) throw new ValidationException("Enter your full name.");
  if (typeof password !== "string" || password.length < 12)
    throw new ValidationException("Use a password of at least 12 characters.");
  if (Buffer.byteLength(password) > 72)
    throw new ValidationException("That password is too long. Choose a shorter one.");
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
    throw new ValidationException("Verify your email before creating an account.");

  const key = signupKey(`verified:${emailKey(token)}`);
  const email = await Redis.client.get(key);
  if (!email) throw new ValidationException("Email verification expired. Request a new code.");
  if (await accountUsingEmail(email))
    throw new ConflictException("An account already uses this email. Sign in to continue.");

  const passwordHash = await hashPassword(password);
  const confirmedEmail = await Redis.client.getDel(key);
  if (confirmedEmail !== email) throw new ValidationException("Email verification expired. Request a new code.");
  let user;
  try {
    user = await UserModel.create({ loginId: email, email, name, passwordHash, isActive: true });
  } catch (error: any) {
    if (error.code === 11000)
      throw new ConflictException("An account already uses this email. Sign in to continue.");
    await Redis.client.set(key, email, { NX: true, EX: codeLifetime });
    throw error;
  }

  return sendCompanySession(req, res, user, undefined, 201);
}
