import type { NextFunction, Request, Response } from "express";
import { and, eq, gt, isNull } from "drizzle-orm";
import { type UserRole, USER_ROLES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { refreshTokens, storeUsers, users } from "../db/schema/index.ts";
import { checkUserSessionStatus, extractBearerToken, verifyAccessToken } from "../services/token.service.ts";
import { forbidden, unauthorized } from "../utils/errors.ts";

export interface AuthenticatedUser {
  id: number;
  phone: string | null;
  name: string;
  role: UserRole;
  tokenVersion: number;
  sid: number;
  isCodBlocked: boolean;
  unpaidDebtPiasters: number;
  storeId?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

/**
 * Verifies Bearer JWT, enforces active/unbanned status and tokenVersion match in DB
 * so banned users' existing access tokens are invalidated immediately.
 */
export async function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    throw unauthorized("يرجى تسجيل الدخول للمتابعة");
  }

  let payload;
  try {
    payload = await verifyAccessToken(token);
  } catch {
    throw unauthorized("انتهت صلاحية الجلسة أو رمز الدخول غير صالح", "INVALID_TOKEN");
  }

  const [user] = await db.select().from(users).where(eq(users.id, payload.userId));
  const sessionStatus = checkUserSessionStatus(user, payload.tokenVersion);
  if (sessionStatus === "inactive") {
    throw unauthorized("الحساب غير نشط أو غير موجود", "ACCOUNT_INACTIVE");
  }
  if (sessionStatus === "banned") {
    throw forbidden("تم إيقاف هذا الحساب", "ACCOUNT_BANNED");
  }
  if (sessionStatus === "revoked") {
    throw unauthorized("تم تسجيل الخروج من هذه الجلسة، يرجى تسجيل الدخول مجدداً", "TOKEN_REVOKED");
  }

  const [session] = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.id, payload.sid),
        eq(refreshTokens.userId, user.id),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, new Date()),
      ),
    );
  if (!session) {
    throw unauthorized("تم تسجيل الخروج من هذه الجلسة، يرجى تسجيل الدخول مجدداً", "TOKEN_REVOKED");
  }

  const authUser: AuthenticatedUser = {
    id: user.id,
    phone: user.phone,
    name: user.name,
    role: user.role as UserRole,
    tokenVersion: user.tokenVersion,
    sid: payload.sid,
    isCodBlocked: user.isCodBlocked,
    unpaidDebtPiasters: user.unpaidDebtPiasters,
  };

  if (user.role === USER_ROLES.STORE_USER) {
    const [membership] = await db
      .select({ storeId: storeUsers.storeId })
      .from(storeUsers)
      .where(eq(storeUsers.userId, user.id));
    if (membership) {
      authUser.storeId = membership.storeId;
    }
  }

  req.user = authUser;
  next();
}

export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      throw unauthorized();
    }
    if (!allowedRoles.includes(req.user.role)) {
      throw forbidden("ليس لديك صلاحية للقيام بهذا الإجراء", "FORBIDDEN_ROLE");
    }
    next();
  };
}
