import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { env } from "../config/env.ts";
import { serviceUnavailable, unauthorized } from "../utils/errors.ts";

const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const APPLE_JWKS = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));

function parseClientIds(raw: string): string[] {
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export interface VerifiedGoogleProfile {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
}

export interface VerifiedAppleProfile {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

export interface OAuthVerifyOptions {
  jwks?: JWTVerifyGetKey;
  clientIds?: string[];
}

export async function verifyGoogleIdToken(
  idToken: string,
  options?: OAuthVerifyOptions,
): Promise<VerifiedGoogleProfile> {
  const clientIds = options?.clientIds ?? parseClientIds(env.GOOGLE_CLIENT_IDS);
  if (clientIds.length === 0) {
    throw serviceUnavailable("Google sign-in is not configured", "GOOGLE_AUTH_NOT_CONFIGURED");
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, options?.jwks ?? GOOGLE_JWKS, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: clientIds,
    }));
  } catch {
    throw unauthorized("Invalid or expired Google token", "INVALID_GOOGLE_TOKEN");
  }

  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const emailVerified = payload.email_verified === true;
  if (!sub || !email || !emailVerified) {
    throw unauthorized("Google account email is missing or unverified", "INVALID_GOOGLE_TOKEN");
  }

  return {
    sub,
    email,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : null,
    picture:
      typeof payload.picture === "string" && payload.picture.trim() ? payload.picture.trim() : null,
  };
}

export async function verifyAppleIdentityToken(
  identityToken: string,
  nonce?: string,
  options?: OAuthVerifyOptions,
): Promise<VerifiedAppleProfile> {
  const clientIds = options?.clientIds ?? parseClientIds(env.APPLE_CLIENT_IDS);
  if (clientIds.length === 0) {
    throw serviceUnavailable("Apple sign-in is not configured", "APPLE_AUTH_NOT_CONFIGURED");
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(identityToken, options?.jwks ?? APPLE_JWKS, {
      issuer: "https://appleid.apple.com",
      audience: clientIds,
    }));
  } catch {
    throw unauthorized("Invalid or expired Apple token", "INVALID_APPLE_TOKEN");
  }

  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub) {
    throw unauthorized("Invalid Apple token subject", "INVALID_APPLE_TOKEN");
  }

  if (nonce !== undefined) {
    const tokenNonce = typeof payload.nonce === "string" ? payload.nonce : "";
    if (!tokenNonce || tokenNonce !== sha256Hex(nonce)) {
      throw unauthorized("Apple token nonce mismatch", "INVALID_APPLE_TOKEN");
    }
  }

  const email =
    typeof payload.email === "string" && payload.email.trim()
      ? payload.email.trim().toLowerCase()
      : null;
  // Apple sends email_verified as either boolean true or the string "true".
  const emailVerified = payload.email_verified === true || payload.email_verified === "true";

  return {
    sub,
    email,
    emailVerified,
  };
}
