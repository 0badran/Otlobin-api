import { index, integer, pgTable, serial, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { users } from "./users.ts";

/**
 * What a push told someone, kept so a notification that landed at a bad moment can still be read.
 * One row per push, carrying the same text the phone showed; the id is the cursor, because it is
 * written in the order the notifications happened.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The event name the push was sent for, such as order:delivered. */
    type: varchar("type", { length: 60 }).notNull(),
    /** The body the person saw. */
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (table) => [index("notifications_user_id_idx").on(table.userId, table.id)],
);
