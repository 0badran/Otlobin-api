import { and, count, desc, eq, isNull } from "drizzle-orm";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { otpCodes, parentOrders, users } from "../../db/schema/index.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { sendLoginOtp } from "../../services/notification.service.ts";
import { generateNumericOtp, hashOtp, verifyOtpHash } from "../../services/otp.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";

/** The purpose a phone-change code is stored under, so it can never be used as a login code. */
export const PHONE_CHANGE_OTP_PURPOSE = "phone_change";

export interface CustomerProfile {
  id: number;
  name: string;
  phone: string;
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
    throw notFound("Customer not found");
  }

  const [orders] = await db
    .select({ total: count() })
    .from(parentOrders)
    .where(eq(parentOrders.customerId, customerId));

  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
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
    throw notFound("Customer not found");
  }
  return getCustomerProfile(customerId);
}

/**
 * Step one of a phone change: a code goes to the new number and nothing else happens. The account
 * keeps its current number until that code comes back, so a typo in the new number changes nothing.
 */
export async function requestPhoneChange(customerId: number, newPhone: string): Promise<void> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("Customer not found");
  }
  if (customer.phone === newPhone) {
    throw badRequest("That is already the number on this account", "PHONE_UNCHANGED");
  }

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.phone, newPhone));
  if (taken) {
    throw conflict("Phone number is already registered", "PHONE_TAKEN");
  }

  const code = generateNumericOtp(6);
  await db.insert(otpCodes).values({
    phone: newPhone,
    codeHash: hashOtp(code, newPhone),
    purpose: PHONE_CHANGE_OTP_PURPOSE,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
  });
  await sendLoginOtp(newPhone, code);
}

/**
 * Step two: the code proves the new number, and only then does the account move to it. The old
 * number is released in the same transaction that saves the new one.
 */
export async function confirmPhoneChange(
  customerId: number,
  newPhone: string,
  code: string,
): Promise<CustomerProfile> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("Customer not found");
  }
  if (customer.phone === newPhone) {
    throw badRequest("That is already the number on this account", "PHONE_UNCHANGED");
  }

  const [otp] = await db
    .select()
    .from(otpCodes)
    .where(
      and(
        eq(otpCodes.phone, newPhone),
        eq(otpCodes.purpose, PHONE_CHANGE_OTP_PURPOSE),
        isNull(otpCodes.consumedAt),
      ),
    )
    .orderBy(desc(otpCodes.createdAt))
    .limit(1);

  if (!otp) {
    throw badRequest("No active code for this phone number", "OTP_NOT_FOUND");
  }
  if (otp.expiresAt.getTime() <= Date.now()) {
    throw badRequest("The code has expired", "OTP_EXPIRED");
  }
  if (otp.attempts >= 5) {
    throw badRequest("Maximum attempts exceeded", "OTP_LOCKED");
  }
  if (!verifyOtpHash(code, newPhone, otp.codeHash)) {
    await db
      .update(otpCodes)
      .set({ attempts: otp.attempts + 1 })
      .where(eq(otpCodes.id, otp.id));
    throw badRequest("Invalid code", "INVALID_OTP");
  }

  await db.transaction(async (tx) => {
    const [taken] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phone, newPhone))
      .for("update");
    if (taken && taken.id !== customerId) {
      throw conflict("Phone number is already registered", "PHONE_TAKEN");
    }

    await tx
      .update(users)
      .set({ phone: newPhone, updatedAt: new Date() })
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
export async function closeCustomerAccount(customerId: number): Promise<void> {
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
  if (!customer) {
    throw notFound("Customer not found");
  }
  if (!customer.isActive) {
    // Already closed: the sessions are dead either way, so this answers the same instead of failing.
    return;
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
