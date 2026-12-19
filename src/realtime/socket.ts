import { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { eq } from "drizzle-orm";
import { getCorsOrigin } from "../config/env.ts";
import { USER_ROLES, type UserRole } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { storeUsers, users } from "../db/schema/index.ts";
import { checkUserSessionStatus, extractBearerToken } from "../services/token.service.ts";

let ioInstance: SocketIOServer | null = null;

export interface SocketAuthPayload {
  userId: number;
  role: UserRole;
  tokenVersion: number;
}

export type VerifyAccessTokenFn = (token: string) => Promise<SocketAuthPayload>;

/**
 * Initializes Socket.io rooms per user, store, driver pool, and admin alerts.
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

      socket.data.userId = user.id;
      socket.data.role = user.role;
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", async (socket: Socket) => {
    const userId = socket.data.userId as number;
    const role = socket.data.role as UserRole;

    await socket.join(`user:${userId}`);

    if (role === USER_ROLES.DRIVER) {
      await socket.join("drivers:available");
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
      if (Number.isInteger(parentOrderId) && parentOrderId > 0) {
        void socket.join(`order:${parentOrderId}`);
      }
    });
  });

  ioInstance = io;
  return io;
}

export function getSocketIO(): SocketIOServer | null {
  return ioInstance;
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
