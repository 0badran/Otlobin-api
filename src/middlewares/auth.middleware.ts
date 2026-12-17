import type { NextFunction, Request, Response } from "express";
import { eq } from "drizzle-orm";
import { type UserRole, USER_ROLES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { storeUsers, users } from "../db/schema/index.ts";
import { checkUserSessionStatus, extractBearerToken, verifyAccessToken } from "../services/token.service.ts";
import { forbidden, unauthorized } from "../utils/errors.ts";

export interface AuthenticatedUser {
  id: number;
  phone: string;
  name: string;
  role: UserRole;
  tokenVersion: number;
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
    throw unauthorized("Missing Bearer token");
  }

  let payload;
  try {
    payload = await verifyAccessToken(token);
  } catch {
    throw unauthorized("Invalid or expired access token", "INVALID_TOKEN");
  }

  const [user] = await db.select().from(users).where(eq(users.id, payload.userId));
  const sessionStatus = checkUserSessionStatus(user, payload.tokenVersion);
  if (sessionStatus === "inactive") {
    throw unauthorized("Account is inactive or not found", "ACCOUNT_INACTIVE");
  }
  if (sessionStatus === "banned") {
    throw forbidden("This account has been suspended", "ACCOUNT_BANNED");
  }
  if (sessionStatus === "revoked") {
    throw unauthorized("Session has been revoked", "TOKEN_REVOKED");
  }

  const authUser: AuthenticatedUser = {
    id: user.id,
    phone: user.phone,
    name: user.name,
    role: user.role as UserRole,
    tokenVersion: user.tokenVersion,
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
      throw forbidden("You do not have permission to perform this action", "FORBIDDEN_ROLE");
    }
    next();
  };
}
