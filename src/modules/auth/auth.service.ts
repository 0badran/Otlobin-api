import bcrypt from "bcryptjs";
import { and, desc, eq, isNull } from "drizzle-orm";
import { USER_ROLES, type UserRole } from "../../config/constants.ts";
import { db, type DbOrTx } from "../../db/index.ts";
import { otpCodes, refreshTokens, users } from "../../db/schema/index.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { sendLoginOtp } from "../../services/notification.service.ts";
import { companyHasAddress } from "../shipping-company/shipping-company.service.ts";
import { generateNumericOtp, hashOtp, verifyOtpHash } from "../../services/otp.service.ts";
import {
  checkUserSessionStatus,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../../services/token.service.ts";
import { badRequest, forbidden, unauthorized } from "../../utils/errors.ts";

export async function issueSessionTokens(
  user: { id: number; role: string; tokenVersion: number },
  deviceLabel?: string,
) {
  const accessToken = await signAccessToken({
    userId: user.id,
    role: user.role as UserRole,
    tokenVersion: user.tokenVersion,
  });
  const refreshToken = await signRefreshToken(user.id, user.tokenVersion);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  await db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: hashRefreshToken(refreshToken),
    deviceLabel: deviceLabel ?? null,
    expiresAt,
  });

  return { accessToken, refreshToken };
}

export async function sendCustomerOtp(phone: string) {
  const [existingUser] = await db.select().from(users).where(eq(users.phone, phone));
  if (existingUser?.isBanned) {
    throw forbidden("This account has been suspended", "ACCOUNT_BANNED");
  }

  const code = generateNumericOtp(6);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

  await db.insert(otpCodes).values({
    phone,
    codeHash: hashOtp(code, phone),
    purpose: "auth",
    expiresAt,
  });

  await sendLoginOtp(phone, code);
}

export async function verifyCustomerOtp(input: {
  phone: string;
  code: string;
  name?: string;
  deviceLabel?: string;
}) {
  const { phone, code, name, deviceLabel } = input;
  const [latestOtp] = await db
    .select()
    .from(otpCodes)
    .where(and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, "auth"), isNull(otpCodes.consumedAt)))
    .orderBy(desc(otpCodes.createdAt))
    .limit(1);

  if (!latestOtp) {
    throw badRequest("No active OTP found for this phone number", "OTP_NOT_FOUND");
  }
  if (latestOtp.expiresAt.getTime() <= Date.now()) {
    throw badRequest("OTP has expired", "OTP_EXPIRED");
  }
  if (latestOtp.attempts >= 5) {
    throw badRequest("Maximum OTP attempts exceeded", "OTP_LOCKED");
  }

  if (!verifyOtpHash(code, phone, latestOtp.codeHash)) {
    await db
      .update(otpCodes)
      .set({ attempts: latestOtp.attempts + 1 })
      .where(eq(otpCodes.id, latestOtp.id));
    throw badRequest("Invalid OTP code", "INVALID_OTP");
  }

  await db
    .update(otpCodes)
    .set({ consumedAt: new Date() })
    .where(eq(otpCodes.id, latestOtp.id));

  let [user] = await db.select().from(users).where(eq(users.phone, phone));
  if (!user) {
    const [created] = await db
      .insert(users)
      .values({
        phone,
        name: name ?? `Customer ${phone.slice(-4)}`,
        role: USER_ROLES.CUSTOMER,
      })
      .returning();
    user = created;
  } else {
    if (user.isBanned) throw forbidden("This account has been suspended", "ACCOUNT_BANNED");
    if (!user.isActive) throw forbidden("This account is inactive", "ACCOUNT_INACTIVE");
    if (user.role !== USER_ROLES.CUSTOMER) {
      throw forbidden("Please use staff login for this phone number", "ROLE_MISMATCH");
    }
    if (name && name !== user.name) {
      const [updated] = await db
        .update(users)
        .set({ name, updatedAt: new Date() })
        .where(eq(users.id, user.id))
        .returning();
      user = updated;
    }
  }

  const tokens = await issueSessionTokens(user, deviceLabel);
  return {
    ...tokens,
    user: {
      id: user.id,
      phone: user.phone,
      name: user.name,
      role: user.role,
      unpaidDebtPiasters: user.unpaidDebtPiasters,
    },
  };
}

export async function loginStaffUser(input: {
  phone: string;
  password: string;
  deviceLabel?: string;
}) {
  const [user] = await db.select().from(users).where(eq(users.phone, input.phone));
  if (!user || !user.passwordHash || user.role === USER_ROLES.CUSTOMER) {
    throw unauthorized("Invalid credentials", "INVALID_CREDENTIALS");
  }
  if (user.isBanned) throw forbidden("Account has been suspended", "ACCOUNT_BANNED");
  if (!user.isActive) throw forbidden("Account is inactive", "ACCOUNT_INACTIVE");

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw unauthorized("Invalid credentials", "INVALID_CREDENTIALS");
  }

  const tokens = await issueSessionTokens(user, input.deviceLabel);
  // The company dashboard nudges a fresh account to change its password and add its address.
  // hasDefaultPassword already says the first is outstanding; hasAddress says the second is.
  // Null for roles that have no address at all.
  const hasAddress =
    user.role === USER_ROLES.SHIPPING_COMPANY ? await companyHasAddress(user.id) : null;
  return {
    ...tokens,
    user: {
      id: user.id,
      phone: user.phone,
      name: user.name,
      role: user.role,
      hasDefaultPassword: user.hasDefaultPassword,
      hasAddress,
    },
  };
}

export async function rotateRefreshToken(refreshToken: string) {
  let payload;
  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    throw unauthorized("Invalid or expired refresh token", "INVALID_REFRESH_TOKEN");
  }

  const tokenHash = hashRefreshToken(refreshToken);
  const [stored] = await db
    .select()
    .from(refreshTokens)
    .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));

  if (!stored || stored.expiresAt.getTime() <= Date.now()) {
    throw unauthorized("Refresh token revoked or expired", "REFRESH_REVOKED");
  }

  const [user] = await db.select().from(users).where(eq(users.id, payload.userId));
  if (checkUserSessionStatus(user, payload.tokenVersion) !== "ok") {
    throw forbidden("Session is no longer valid", "SESSION_INVALIDATED");
  }

  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(eq(refreshTokens.id, stored.id));

  return issueSessionTokens(user, stored.deviceLabel ?? undefined);
}

export async function revokeActiveRefreshTokens(
  executor: DbOrTx,
  userId: number,
  now: Date = new Date(),
): Promise<void> {
  await executor
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

export async function logoutAllSessions(userId: number, currentTokenVersion: number) {
  const now = new Date();
  await db
    .update(users)
    .set({ tokenVersion: currentTokenVersion + 1, updatedAt: now })
    .where(eq(users.id, userId));
  await revokeActiveRefreshTokens(db, userId, now);
  disconnectUserSockets(userId);
}
