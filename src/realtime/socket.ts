import { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { and, eq, gt, isNull } from "drizzle-orm";
import { getCorsOrigin } from "../config/env.ts";
import { USER_ROLES, type UserRole } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { orderStops, parentOrders, refreshTokens, storeUsers, users } from "../db/schema/index.ts";
import { checkUserSessionStatus, extractBearerToken } from "../services/token.service.ts";

let ioInstance: SocketIOServer | null = null;

export interface SocketAuthPayload {
  userId: number;
  role: UserRole;
  tokenVersion: number;
  sid: number;
}

export type VerifyAccessTokenFn = (token: string) => Promise<SocketAuthPayload>;

/**
 * Initializes Socket.io rooms per user, store, shipping company and admin alerts.
 */
export function initSocketServer(
  httpServer: HttpServer,
  verifyAccessToken: VerifyAccessTokenFn,
): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: getCorsOrigin(),
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const rawToken =
        (typeof socket.handshake.auth?.token === "string" && socket.handshake.auth.token) ||
        extractBearerToken(socket.handshake.headers.authorization) ||
        "";

      if (!rawToken) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      const payload = await verifyAccessToken(rawToken);
      const [user] = await db.select().from(users).where(eq(users.id, payload.userId));
      if (checkUserSessionStatus(user, payload.tokenVersion) !== "ok") {
        next(new Error("FORBIDDEN"));
        return;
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
        next(new Error("UNAUTHORIZED"));
        return;
      }

      socket.data.userId = user.id;
      socket.data.role = user.role;
      socket.data.sid = payload.sid;
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", async (socket: Socket) => {
    const userId = socket.data.userId as number;
    const role = socket.data.role as UserRole;
    const sid = socket.data.sid as number;

    await socket.join(`user:${userId}`);
    await socket.join(`session:${sid}`);

    if (role === USER_ROLES.DRIVER) {
    }

    if (role === USER_ROLES.ADMIN || role === USER_ROLES.SHIPPING_COMPANY) {
      await socket.join("admin:alerts");
    }

    if (role === USER_ROLES.SHIPPING_COMPANY) {
      await socket.join("shipping_companies");
    }

    if (role === USER_ROLES.STORE_USER) {
      const memberships = await db
        .select({ storeId: storeUsers.storeId })
        .from(storeUsers)
        .where(eq(storeUsers.userId, userId));
      for (const m of memberships) {
        await socket.join(`store:${m.storeId}`);
      }
    }

    socket.on("order:subscribe", (parentOrderId: number) => {
      if (!Number.isInteger(parentOrderId) || parentOrderId <= 0) {
        return;
      }
      void (async () => {
        try {
          // The order room carries the driver's live position, so it opens only to the people the
          // order belongs to. Anyone else is left out of it without being told the order exists.
          if (await userCanAccessOrder(userId, role, parentOrderId)) {
            await socket.join(`order:${parentOrderId}`);
          }
        } catch {
          // A check that cannot answer keeps the socket out of the room.
        }
      })();
    });
  });

  ioInstance = io;
  return io;
}

export function getSocketIO(): SocketIOServer | null {
  return ioInstance;
}

/**
 * Whether this user's order room is this order. The customer who placed it, the driver carrying it,
 * the stores that have a stop on it, the shipping company that owns that driver and an admin. An
 * order id alone is not a key to the room: it is someone else's order until one of these says it is
 * not.
 */
export async function userCanAccessOrder(
  userId: number,
  role: UserRole,
  parentOrderId: number,
): Promise<boolean> {
  const [order] = await db
    .select({
      customerId: parentOrders.customerId,
      driverId: parentOrders.driverId,
    })
    .from(parentOrders)
    .where(eq(parentOrders.id, parentOrderId));

  if (!order) {
    return false;
  }

  switch (role) {
    case USER_ROLES.ADMIN:
      return true;
    case USER_ROLES.CUSTOMER:
      return order.customerId === userId;
    case USER_ROLES.DRIVER:
      return order.driverId === userId;
    case USER_ROLES.STORE_USER: {
      const [stop] = await db
        .select({ id: orderStops.id })
        .from(orderStops)
        .innerJoin(storeUsers, eq(storeUsers.storeId, orderStops.storeId))
        .where(
          and(eq(orderStops.parentOrderId, parentOrderId), eq(storeUsers.userId, userId)),
        )
        .limit(1);
      return stop !== undefined;
    }
    case USER_ROLES.SHIPPING_COMPANY: {
      if (order.driverId === null) {
        return false;
      }
      const [driver] = await db
        .select({ shippingCompanyId: users.shippingCompanyId })
        .from(users)
        .where(eq(users.id, order.driverId));
      return driver?.shippingCompanyId === userId;
    }
    default:
      return false;
  }
}

/**
 * Immediately disconnects all active Socket.io sessions for a banned/revoked user.
 */
export function disconnectUserSockets(userId: number): void {
  if (!ioInstance) {
    return;
  }
  ioInstance.in(`user:${userId}`).disconnectSockets(true);
}

/**
 * Disconnects sockets belonging to a single session without affecting other devices.
 */
export function disconnectSessionSockets(sessionId: number): void {
  if (!ioInstance) {
    return;
  }
  ioInstance.in(`session:${sessionId}`).disconnectSockets(true);
}

/**
 * Disconnects all sockets for a user except the specified active session.
 */
export function disconnectUserSocketsExcept(userId: number, keepSessionId: number): void {
  if (!ioInstance) {
    return;
  }
  ioInstance.in(`user:${userId}`).except(`session:${keepSessionId}`).disconnectSockets(true);
}
