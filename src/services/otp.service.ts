import crypto from "node:crypto";
import { env } from "../config/env.ts";

/**
 * Generates a cryptographically random numeric OTP of the requested length (4 or 6 digits).
 * In development, 6-digit email OTPs use the fixed test code "123456".
 */
export function generateNumericOtp(digits: 4 | 6): string {
  if (env.NODE_ENV === "development" && digits === 6) {
    return "123456";
  }
  const max = 10 ** digits;
  return crypto.randomInt(0, max).toString().padStart(digits, "0");
}

/**
 * Hashes an OTP code with a scoped salt using SHA-256.
 */
export function hashOtp(code: string, scopeSalt: string): string {
  return crypto.createHash("sha256").update(`${scopeSalt}:${code}`).digest("hex");
}

/**
 * Constant-time comparison between a plain OTP code and its stored SHA-256 hash.
 */
export function verifyOtpHash(code: string, scopeSalt: string, storedHash: string): boolean {
  const computed = Buffer.from(hashOtp(code, scopeSalt), "hex");
  const expected = Buffer.from(storedHash, "hex");
  if (computed.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(computed, expected);
}
