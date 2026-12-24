import bcrypt from "bcryptjs";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { otpCodes, parentOrders, users } from "../../db/schema/index.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { sendEmailOtp } from "../../services/email.service.ts";
import { generateNumericOtp, hashOtp, verifyOtpHash } from "../../services/otp.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";

/** The purpose an email-change code is stored under, so it can never be used as a login code. */
export const EMAIL_CHANGE_OTP_PURPOSE = "email_change";

export interface CustomerProfile {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  avatarUrl: string | null;
  hasPassword: boolean;
  createdAt: Date;
  unpaidDebtPiasters: number;
  ordersCount: number;
}

export async function getCustomerProfile(customerId: number): Promise<CustomerProfile> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("الحساب غير موجود");
  }

  const [orders] = await db
    .select({ total: count() })
    .from(parentOrders)
    .where(eq(parentOrders.customerId, customerId));

  return {
    id: customer.id,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    avatarUrl: customer.avatarUrl,
    hasPassword: Boolean(customer.passwordHash),
    createdAt: customer.createdAt,
    unpaidDebtPiasters: customer.unpaidDebtPiasters,
    ordersCount: Number(orders?.total ?? 0),
  };
}

export async function updateCustomerName(
  customerId: number,
  name: string,
): Promise<CustomerProfile> {
  const [updated] = await db
    .update(users)
    .set({ name, updatedAt: new Date() })
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)))
    .returning();
  if (!updated) {
    throw notFound("الحساب غير موجود");
  }
  return getCustomerProfile(customerId);
}

/**
 * Step one of an email change: a code goes to the new email and nothing else happens. The account
 * keeps its current email until that code comes back, so a typo in the new email changes nothing.
 */
export async function requestEmailChange(customerId: number, newEmail: string): Promise<void> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("الحساب غير موجود");
  }
  if (customer.email === newEmail) {
    throw badRequest("هذا البريد الإلكتروني مسجل بالفعل على حسابك", "EMAIL_UNCHANGED");
  }

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, newEmail));
  if (taken) {
    throw conflict("هذا البريد الإلكتروني مستخدم في حساب آخر", "EMAIL_TAKEN");
  }

  const code = generateNumericOtp(6);
  await db.insert(otpCodes).values({
    email: newEmail,
    codeHash: hashOtp(code, newEmail),
    purpose: EMAIL_CHANGE_OTP_PURPOSE,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
  });
  await sendEmailOtp(newEmail, code, "email_change");
}

/**
 * Step two: the code proves ownership of the new email, and only then does the account move to it.
 */
export async function confirmEmailChange(
  customerId: number,
  newEmail: string,
  code: string,
): Promise<CustomerProfile> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("الحساب غير موجود");
  }
  if (customer.email === newEmail) {
    throw badRequest("هذا البريد الإلكتروني مسجل بالفعل على حسابك", "EMAIL_UNCHANGED");
  }

  const [otp] = await db
    .select()
    .from(otpCodes)
    .where(
      and(
        eq(otpCodes.email, newEmail),
        eq(otpCodes.purpose, EMAIL_CHANGE_OTP_PURPOSE),
        isNull(otpCodes.consumedAt),
      ),
    )
    .orderBy(desc(otpCodes.createdAt))
    .limit(1);

  if (!otp) {
    throw badRequest("لا يوجد رمز تحقق نشط لهذا البريد الإلكتروني", "OTP_NOT_FOUND");
  }
  if (otp.expiresAt.getTime() <= Date.now()) {
    throw badRequest("انتهت صلاحية رمز التحقق", "OTP_EXPIRED");
  }
  if (otp.attempts >= 5) {
    throw badRequest("تم تجاوز الحد الأقصى لمحاولات إدخال الرمز، يرجى طلب رمز جديد", "OTP_LOCKED");
  }
  if (!verifyOtpHash(code, newEmail, otp.codeHash)) {
    await db
      .update(otpCodes)
      .set({ attempts: otp.attempts + 1 })
      .where(eq(otpCodes.id, otp.id));
    throw badRequest("رمز التحقق غير صحيح", "INVALID_OTP");
  }

  await db.transaction(async (tx) => {
    const [taken] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, newEmail))
      .for("update");
    if (taken && taken.id !== customerId) {
      throw conflict("هذا البريد الإلكتروني مستخدم في حساب آخر", "EMAIL_TAKEN");
    }

    await tx
      .update(users)
      .set({ email: newEmail, updatedAt: new Date() })
      .where(eq(users.id, customerId));
    await tx.update(otpCodes).set({ consumedAt: new Date() }).where(eq(otpCodes.id, otp.id));
  });

  return getCustomerProfile(customerId);
}

/**
 * Closing the account. Orders, the ledger, ratings and complaints all point at this row, so it is
 * never deleted: the account is deactivated, every session is revoked and the login path refuses it
 * from then on. A hard delete would have to move or null out every one of those references, and the
 * money rows are not the customer's to erase.
 */
export async function closeCustomerAccount(
  customerId: number,
  password?: string,
): Promise<void> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("الحساب غير موجود");
  }
  if (!customer.isActive) {
    // Already closed: the sessions are dead either way, so this answers the same instead of failing.
    return;
  }

  if (customer.passwordHash) {
    if (!password) {
      throw badRequest("يرجى إدخال كلمة المرور لتأكيد إغلاق الحساب", "PASSWORD_REQUIRED");
    }
    const matches = await bcrypt.compare(password, customer.passwordHash);
    if (!matches) {
      throw badRequest("كلمة المرور غير صحيحة", "INVALID_PASSWORD");
    }
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ isActive: false, tokenVersion: customer.tokenVersion + 1, updatedAt: now })
      .where(eq(users.id, customerId));
    await revokeActiveRefreshTokens(tx, customerId, now);
  });

  disconnectUserSockets(customerId);
}
