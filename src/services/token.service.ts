import crypto from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { env } from "../config/env.ts";
import { type UserRole } from "../config/constants.ts";

const accessSecret = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const refreshSecret = new TextEncoder().encode(env.JWT_REFRESH_SECRET);
const otpCipherKey = crypto.createHash("sha256").update(env.JWT_ACCESS_SECRET).digest();
const registrationSecret = crypto
  .createHash("sha256")
  .update(`customer-registration:${env.JWT_ACCESS_SECRET}`)
  .digest();

export const REGISTRATION_TOKEN_TTL_SECONDS = 15 * 60;

export interface AccessTokenPayload {
  userId: number;
  role: UserRole;
  tokenVersion: number;
  sid: number;
}

export async function signAccessToken(payload: AccessTokenPayload): Promise<string> {
  return new SignJWT({
    role: payload.role,
    tokenVersion: payload.tokenVersion,
    sid: payload.sid,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(payload.userId))
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(accessSecret);
}

export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, accessSecret);
  const userId = Number(payload.sub);
  const role = payload.role as UserRole;
  const tokenVersion = Number(payload.tokenVersion);
  const sid = Number(payload.sid);
  if (
    !Number.isInteger(userId) ||
    !role ||
    !Number.isInteger(tokenVersion) ||
    !Number.isInteger(sid) ||
    sid <= 0
  ) {
    throw new Error("Invalid access token payload");
  }
  return { userId, role, tokenVersion, sid };
}

export async function signRefreshToken(userId: number, tokenVersion: number): Promise<string> {
  return new SignJWT({
    tokenVersion,
    jti: crypto.randomUUID(),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime("30d")
    .sign(refreshSecret);
}

export async function verifyRefreshToken(
  token: string,
): Promise<{ userId: number; tokenVersion: number }> {
  const { payload } = await jwtVerify(token, refreshSecret);
  const userId = Number(payload.sub);
  const tokenVersion = Number(payload.tokenVersion);
  if (!Number.isInteger(userId) || !Number.isInteger(tokenVersion)) {
    throw new Error("Invalid refresh token payload");
  }
  return { userId, tokenVersion };
}

export async function signRegistrationToken(email: string): Promise<string> {
  return new SignJWT({
    email,
    purpose: "customer_register",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${REGISTRATION_TOKEN_TTL_SECONDS}s`)
    .sign(registrationSecret);
}

export async function verifyRegistrationToken(token: string): Promise<{ email: string }> {
  const { payload } = await jwtVerify(token, registrationSecret, {
    algorithms: ["HS256"],
  });
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (payload.purpose !== "customer_register" || !email) {
    throw new Error("Invalid registration token payload");
  }
  return { email };
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function extractBearerToken(authHeader?: string): string | null {
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  return token || null;
}

export type UserSessionStatus = "ok" | "inactive" | "banned" | "revoked";

export function checkUserSessionStatus(
  user: { isActive: boolean; isBanned: boolean; tokenVersion: number } | undefined,
  expectedTokenVersion: number,
): UserSessionStatus {
  if (!user || !user.isActive) {
    return "inactive";
  }
  if (user.isBanned) {
    return "banned";
  }
  if (user.tokenVersion !== expectedTokenVersion) {
    return "revoked";
  }
  return "ok";
}

/**
 * Encrypts a 4-digit stop pickup/return OTP so the driver can display it on arrival
 * while keeping the database column unreadable at rest.
 */
export function encryptStopOtp(plainCode: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", otpCipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(plainCode, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptStopOtp(cipherPayload: string): string {
  const [ivHex, tagHex, dataHex] = cipherPayload.split(":");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    otpCipherKey,
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}
