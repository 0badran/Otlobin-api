import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { notifications } from "../../db/schema/index.ts";
import { notFound } from "../../utils/errors.ts";

type NotificationRow = typeof notifications.$inferSelect;

function notificationView(row: NotificationRow) {
  return {
    id: row.id,
    type: row.type,
    body: row.body,
    createdAt: row.createdAt,
    readAt: row.readAt,
  };
}

/**
 * One row per push, written where the push itself is sent, so a notification the phone never showed
 * is still in the list afterwards.
 */
export async function recordNotification(input: {
  userId: number;
  type: string;
  body: string;
}): Promise<void> {
  await db.insert(notifications).values({
    userId: input.userId,
    type: input.type,
    body: input.body,
  });
}

/**
 * Newest first, paged by id: the cursor is the last id on the page, so a notification written while
 * the person is scrolling cannot shift the next page.
 */
export async function listNotifications(
  userId: number,
  options: { cursor?: number; limit: number },
) {
  const conditions = [eq(notifications.userId, userId)];
  if (options.cursor !== undefined) {
    conditions.push(lt(notifications.id, options.cursor));
  }

  const rows = await db
    .select()
    .from(notifications)
    .where(and(...conditions))
    .orderBy(desc(notifications.id))
    .limit(options.limit + 1);

  const page = rows.slice(0, options.limit);

  const [unread] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));

  return {
    notifications: page.map(notificationView),
    nextCursor: rows.length > options.limit ? (page[page.length - 1]?.id ?? null) : null,
    unreadCount: unread?.count ?? 0,
  };
}

export async function markNotificationRead(userId: number, notificationId: number) {
  const [existing] = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)));

  // Someone else's notification is not a forbidden action the caller can learn about: it is not there.
  if (!existing) {
    throw notFound("Notification not found");
  }
  if (existing.readAt !== null) {
    return notificationView(existing);
  }

  const [updated] = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(eq(notifications.id, existing.id))
    .returning();

  return notificationView(updated);
}

export async function markAllNotificationsRead(userId: number) {
  const rows = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
    .returning({ id: notifications.id });

  return { updated: rows.length };
}
