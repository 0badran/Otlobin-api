import bcrypt from "bcryptjs";
import { and, desc, eq, gt, isNull, ne, or } from "drizzle-orm";
import { MULTI_DEVICE_ROLES, USER_ROLES, type UserRole } from "../../config/constants.ts";
import { db, type DbOrTx } from "../../db/index.ts";
import { deviceTokens, otpCodes, refreshTokens, users } from "../../db/schema/index.ts";
import {
  disconnectSessionSockets,
  disconnectUserSockets,
  disconnectUserSocketsExcept,
} from "../../realtime/socket.ts";
import { sendEmailOtp } from "../../services/email.service.ts";
import {
  verifyAppleIdentityToken,
  verifyGoogleIdToken,
  type OAuthVerifyOptions,
} from "../../services/oauth.service.ts";
import { companyHasAddress } from "../shipping-company/shipping-company.service.ts";
import { generateNumericOtp, hashOtp, verifyOtpHash } from "../../services/otp.service.ts";
import {
  REGISTRATION_TOKEN_TTL_SECONDS,
  checkUserSessionStatus,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
  signRegistrationToken,
  verifyRefreshToken,
  verifyRegistrationToken,
} from "../../services/token.service.ts";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../../utils/errors.ts";

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  return record.code === "23505" || record.cause?.code === "23505";
}

export async function issueSessionTokens(
  user: { id: number; role: string; tokenVersion: number },
  deviceLabel?: string,
  options?: { replacePreviousSessions?: boolean },
) {
  const now = new Date();
  const refreshToken = await signRefreshToken(user.id, user.tokenVersion);
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const replacePrevious = options?.replacePreviousSessions === true;

  const session = await db.transaction(async (tx) => {
    if (replacePrevious) {
      await revokeActiveRefreshTokens(tx, user.id, now);
      await tx
        .update(deviceTokens)
        .set({ isActive: false })
        .where(and(eq(deviceTokens.userId, user.id), eq(deviceTokens.isActive, true)));
    }

    const [created] = await tx
      .insert(refreshTokens)
      .values({
        userId: user.id,
        tokenHash: hashRefreshToken(refreshToken),
        deviceLabel: deviceLabel ?? null,
        expiresAt,
      })
      .returning({ id: refreshTokens.id });

    return created;
  });

  if (replacePrevious) {
    disconnectUserSocketsExcept(user.id, session.id);
  }

  const accessToken = await signAccessToken({
    userId: user.id,
    role: user.role as UserRole,
    tokenVersion: user.tokenVersion,
    sid: session.id,
  });

  return { accessToken, refreshToken };
}

function customerAuthPayload(
  user: typeof users.$inferSelect,
  tokens: { accessToken: string; refreshToken: string },
  isNewUser: boolean,
) {
  return {
    ...tokens,
    isNewUser,
    user: {
      id: user.id,
      email: user.email,
      phone: user.phone,
      name: user.name,
      avatarUrl: user.avatarUrl,
      role: user.role,
      hasPassword: Boolean(user.passwordHash),
      unpaidDebtPiasters: user.unpaidDebtPiasters,
    },
  };
}

function defaultNameFromEmail(email: string): string {
  return (email.split("@")[0] || "Customer").slice(0, 120);
}

export async function sendCustomerOtp(email: string) {
  const [existingUser] = await db.select().from(users).where(eq(users.email, email));
  if (existingUser) {
    if (existingUser.role !== USER_ROLES.CUSTOMER) {
      throw forbidden("يرجى استخدام شاشة دخول الإدارة/الموظفين لهذا الحساب", "ROLE_MISMATCH");
    }
    if (existingUser.isBanned) {
      throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
    }
    if (!existingUser.isActive) {
      throw forbidden("هذا الحساب غير نشط", "ACCOUNT_INACTIVE");
    }
  }

  const code = generateNumericOtp(6);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);

  await db.transaction(async (tx) => {
    await tx
      .update(otpCodes)
      .set({ consumedAt: now })
      .where(
        and(eq(otpCodes.email, email), eq(otpCodes.purpose, "auth"), isNull(otpCodes.consumedAt)),
      );
    await tx.insert(otpCodes).values({
      email,
      codeHash: hashOtp(code, email),
      purpose: "auth",
      expiresAt,
    });
  });

  await sendEmailOtp(email, code, existingUser ? "auth" : "register");
}

export async function verifyCustomerOtp(input: {
  email: string;
  code: string;
  deviceLabel?: string;
}) {
  const { email, code, deviceLabel } = input;
  const [latestOtp] = await db
    .select()
    .from(otpCodes)
    .where(and(eq(otpCodes.email, email), eq(otpCodes.purpose, "auth"), isNull(otpCodes.consumedAt)))
    .orderBy(desc(otpCodes.createdAt))
    .limit(1);

  if (!latestOtp) {
    throw badRequest("لا يوجد رمز تحقق نشط لهذا البريد الإلكتروني", "OTP_NOT_FOUND");
  }
  if (latestOtp.expiresAt.getTime() <= Date.now()) {
    throw badRequest("انتهت صلاحية رمز التحقق", "OTP_EXPIRED");
  }
  if (latestOtp.attempts >= 5) {
    throw badRequest("تم تجاوز الحد الأقصى لمحاولات إدخال الرمز، يرجى طلب رمز جديد", "OTP_LOCKED");
  }

  if (!verifyOtpHash(code, email, latestOtp.codeHash)) {
    await db
      .update(otpCodes)
      .set({ attempts: latestOtp.attempts + 1 })
      .where(eq(otpCodes.id, latestOtp.id));
    throw badRequest("رمز التحقق غير صحيح", "INVALID_OTP");
  }

  const [consumed] = await db
    .update(otpCodes)
    .set({ consumedAt: new Date() })
    .where(and(eq(otpCodes.id, latestOtp.id), isNull(otpCodes.consumedAt)))
    .returning({ id: otpCodes.id });

  if (!consumed) {
    throw badRequest("لا يوجد رمز تحقق نشط لهذا البريد الإلكتروني", "OTP_NOT_FOUND");
  }

  const [user] = await db.select().from(users).where(eq(users.email, email));
  if (!user) {
    const registrationToken = await signRegistrationToken(email);
    return {
      emailVerified: true,
      isNewUser: true,
      email,
      registrationToken,
      expiresInSeconds: REGISTRATION_TOKEN_TTL_SECONDS,
    };
  }

  if (user.role !== USER_ROLES.CUSTOMER) {
    throw forbidden("يرجى استخدام شاشة دخول الإدارة/الموظفين لهذا الحساب", "ROLE_MISMATCH");
  }
  if (user.isBanned) throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
  if (!user.isActive) throw forbidden("هذا الحساب غير نشط", "ACCOUNT_INACTIVE");

  const tokens = await issueSessionTokens(user, deviceLabel, {
    replacePreviousSessions: !MULTI_DEVICE_ROLES.has(user.role as UserRole),
  });
  return customerAuthPayload(user, tokens, false);
}

export async function registerCustomer(input: {
  email: string;
  name: string;
  password: string;
  registrationToken: string;
  deviceLabel?: string;
}) {
  let verified: { email: string };
  try {
    verified = await verifyRegistrationToken(input.registrationToken);
  } catch {
    throw unauthorized("انتهت صلاحية جلسة التحقق، يرجى تأكيد البريد الإلكتروني مجدداً", "INVALID_REGISTRATION_TOKEN");
  }

  const email = input.email.trim().toLowerCase();
  if (email !== verified.email) {
    throw badRequest("البريد الإلكتروني لا يطابق البريد الذي تم التحقق منه", "EMAIL_MISMATCH");
  }

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (existing) {
    throw conflict("هذا البريد الإلكتروني مسجل بالفعل", "EMAIL_TAKEN");
  }

  const passwordHash = await bcrypt.hash(input.password, 10);

  let created: typeof users.$inferSelect;
  try {
    [created] = await db
      .insert(users)
      .values({
        email,
        phone: null,
        name: input.name.trim(),
        passwordHash,
        role: USER_ROLES.CUSTOMER,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw conflict("هذا البريد الإلكتروني مسجل بالفعل", "EMAIL_TAKEN");
    }
    throw err;
  }

  const tokens = await issueSessionTokens(created, input.deviceLabel, {
    replacePreviousSessions: !MULTI_DEVICE_ROLES.has(created.role as UserRole),
  });
  return customerAuthPayload(created, tokens, true);
}

export async function loginCustomerWithPassword(input: {
  email: string;
  password: string;
  deviceLabel?: string;
}) {
  const email = input.email.trim().toLowerCase();
  const [user] = await db.select().from(users).where(eq(users.email, email));
  if (!user || !user.passwordHash || user.role !== USER_ROLES.CUSTOMER) {
    throw unauthorized("البريد الإلكتروني أو كلمة المرور غير صحيحة", "INVALID_CREDENTIALS");
  }

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw unauthorized("البريد الإلكتروني أو كلمة المرور غير صحيحة", "INVALID_CREDENTIALS");
  }

  if (user.isBanned) throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
  if (!user.isActive) throw forbidden("هذا الحساب غير نشط", "ACCOUNT_INACTIVE");

  const tokens = await issueSessionTokens(user, input.deviceLabel, {
    replacePreviousSessions: !MULTI_DEVICE_ROLES.has(user.role as UserRole),
  });
  return customerAuthPayload(user, tokens, false);
}

async function loginOrRegisterOAuthCustomer(input: {
  provider: "google" | "apple";
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  avatarUrl: string | null;
  deviceLabel?: string;
}) {
  const subColumn = input.provider === "google" ? users.googleSub : users.appleSub;
  let [user] = await db.select().from(users).where(eq(subColumn, input.sub));
  let isNewUser = false;

  if (user) {
    if (user.isBanned) throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
    if (!user.isActive) throw forbidden("هذا الحساب غير نشط", "ACCOUNT_INACTIVE");
    if (user.role !== USER_ROLES.CUSTOMER) {
      throw forbidden("يرجى استخدام شاشة دخول الإدارة/الموظفين لهذا الحساب", "ROLE_MISMATCH");
    }
  } else {
    if (!input.email || !input.emailVerified) {
      throw badRequest(
        "يلزم توفير بريد إلكتروني موثّق عند تسجيل الدخول لأول مرة",
        input.provider === "apple" ? "APPLE_EMAIL_REQUIRED" : "INVALID_GOOGLE_TOKEN",
      );
    }

    const [existingByEmail] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email));
    if (existingByEmail) {
      throw conflict("هذا البريد الإلكتروني مسجل بالفعل بطريقة دخول أخرى", "EMAIL_TAKEN");
    }

    const resolvedName = (input.name?.trim() || defaultNameFromEmail(input.email)).slice(0, 120);
    const [created] = await db
      .insert(users)
      .values({
        email: input.email,
        phone: null,
        googleSub: input.provider === "google" ? input.sub : null,
        appleSub: input.provider === "apple" ? input.sub : null,
        avatarUrl: input.avatarUrl,
        name: resolvedName,
        role: USER_ROLES.CUSTOMER,
      })
      .returning();
    user = created;
    isNewUser = true;
  }

  const tokens = await issueSessionTokens(user, input.deviceLabel, {
    replacePreviousSessions: !MULTI_DEVICE_ROLES.has(user.role as UserRole),
  });
  return customerAuthPayload(user, tokens, isNewUser);
}

export async function loginCustomerWithGoogle(
  input: { idToken: string; deviceLabel?: string },
  verifyOptions?: OAuthVerifyOptions,
) {
  const profile = await verifyGoogleIdToken(input.idToken, verifyOptions);
  return loginOrRegisterOAuthCustomer({
    provider: "google",
    sub: profile.sub,
    email: profile.email,
    emailVerified: true,
    name: profile.name,
    avatarUrl: profile.picture,
    deviceLabel: input.deviceLabel,
  });
}

export async function loginCustomerWithApple(
  input: { identityToken: string; name?: string; nonce?: string; deviceLabel?: string },
  verifyOptions?: OAuthVerifyOptions,
) {
  const profile = await verifyAppleIdentityToken(input.identityToken, input.nonce, verifyOptions);
  return loginOrRegisterOAuthCustomer({
    provider: "apple",
    sub: profile.sub,
    email: profile.email,
    emailVerified: profile.emailVerified,
    name: input.name ?? null,
    avatarUrl: null,
    deviceLabel: input.deviceLabel,
  });
}

export async function loginStaffUser(input: {
  phone: string;
  password: string;
  deviceLabel?: string;
}) {
  const [user] = await db.select().from(users).where(eq(users.phone, input.phone));
  if (!user || !user.passwordHash || user.role === USER_ROLES.CUSTOMER) {
    throw unauthorized("بيانات الدخول غير صحيحة", "INVALID_CREDENTIALS");
  }
  if (user.isBanned) throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
  if (!user.isActive) throw forbidden("هذا الحساب غير نشط", "ACCOUNT_INACTIVE");

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw unauthorized("بيانات الدخول غير صحيحة", "INVALID_CREDENTIALS");
  }

  const tokens = await issueSessionTokens(user, input.deviceLabel, {
    replacePreviousSessions: !MULTI_DEVICE_ROLES.has(user.role as UserRole),
  });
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
    throw unauthorized("انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً", "INVALID_REFRESH_TOKEN");
  }

  const now = new Date();
  const tokenHash = hashRefreshToken(refreshToken);
  const newRefreshToken = await signRefreshToken(payload.userId, payload.tokenVersion);
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  const rotated = await db.transaction(async (tx) => {
    const [stored] = await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(refreshTokens.tokenHash, tokenHash),
          isNull(refreshTokens.revokedAt),
          gt(refreshTokens.expiresAt, now),
        ),
      )
      .returning({
        id: refreshTokens.id,
        deviceLabel: refreshTokens.deviceLabel,
      });

    if (!stored) {
      throw unauthorized("انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً", "REFRESH_REVOKED");
    }

    const [user] = await tx.select().from(users).where(eq(users.id, payload.userId));
    if (checkUserSessionStatus(user, payload.tokenVersion) !== "ok") {
      throw forbidden("الجلسة لم تعد صالحة، يرجى تسجيل الدخول مجدداً", "SESSION_INVALIDATED");
    }

    const [newSession] = await tx
      .insert(refreshTokens)
      .values({
        userId: user.id,
        tokenHash: hashRefreshToken(newRefreshToken),
        deviceLabel: stored.deviceLabel,
        expiresAt,
      })
      .returning({ id: refreshTokens.id });

    await tx
      .update(deviceTokens)
      .set({ sessionId: newSession.id })
      .where(and(eq(deviceTokens.userId, user.id), eq(deviceTokens.sessionId, stored.id)));

    return { user, sessionId: newSession.id };
  });

  const accessToken = await signAccessToken({
    userId: rotated.user.id,
    role: rotated.user.role as UserRole,
    tokenVersion: rotated.user.tokenVersion,
    sid: rotated.sessionId,
  });

  return { accessToken, refreshToken: newRefreshToken };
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

export async function logoutCurrentSession(userId: number, sid: number): Promise<void> {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(eq(refreshTokens.id, sid), eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)),
      );
    await tx
      .update(deviceTokens)
      .set({ isActive: false })
      .where(
        and(eq(deviceTokens.userId, userId), eq(deviceTokens.sessionId, sid), eq(deviceTokens.isActive, true)),
      );
  });
  disconnectSessionSockets(sid);
}

export async function logoutOtherSessionsWithPassword(
  userId: number,
  currentSid: number,
  password: string,
): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user?.passwordHash) {
    throw badRequest("هذا الحساب لا يحتوي على كلمة مرور للتحقق", "NO_PASSWORD");
  }

  const matches = await bcrypt.compare(password, user.passwordHash);
  if (!matches) {
    throw badRequest("كلمة المرور الحالية غير صحيحة", "INVALID_PASSWORD");
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(refreshTokens.userId, userId),
          ne(refreshTokens.id, currentSid),
          isNull(refreshTokens.revokedAt),
        ),
      );
    await tx
      .update(deviceTokens)
      .set({ isActive: false })
      .where(
        and(
          eq(deviceTokens.userId, userId),
          eq(deviceTokens.isActive, true),
          or(isNull(deviceTokens.sessionId), ne(deviceTokens.sessionId, currentSid)),
        ),
      );
  });
  disconnectUserSocketsExcept(userId, currentSid);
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

/**
 * Resets a staff account password (store_user, shipping_company, or driver) back to its phone
 * number and sets hasDefaultPassword = true. Active sessions are intentionally kept alive; other
 * devices are only signed out explicitly via POST /api/v1/auth/logout-all.
 */
export async function resetAccountPasswordToDefault(
  userId: number,
  expectedRole: UserRole,
): Promise<{ userId: number; role: UserRole; phone: string; hasDefaultPassword: true }> {
  const [user] = await db
    .select({ id: users.id, role: users.role, phone: users.phone })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.role, expectedRole)));

  if (!user) {
    throw notFound("الحساب غير موجود");
  }
  if (!user.phone) {
    throw badRequest("الحساب لا يحتوي على رقم هاتف", "PHONE_REQUIRED");
  }

  const passwordHash = await bcrypt.hash(user.phone, 10);
  await db
    .update(users)
    .set({ passwordHash, hasDefaultPassword: true, updatedAt: new Date() })
    .where(eq(users.id, user.id));

  return {
    userId: user.id,
    role: expectedRole,
    phone: user.phone,
    hasDefaultPassword: true,
  };
}
