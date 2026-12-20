import { sql } from "drizzle-orm";
import {
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { orderStops, parentOrders } from "./orders.ts";
import { stores } from "./stores.ts";
import { users } from "./users.ts";

/**
 * One rating per target per order. A store rating has no driver and a driver rating has no store, so
 * the two rules are two partial unique indexes rather than one over the three columns: a plain unique
 * index over (order, store, driver) would never fire for a driver rating, because its store column is
 * NULL and NULLs are all distinct in Postgres.
 */
export const orderRatings = pgTable(
  "order_ratings",
  {
    id: serial("id").primaryKey(),
    parentOrderId: integer("parent_order_id")
      .notNull()
      .references(() => parentOrders.id, { onDelete: "cascade" }),
    orderStopId: integer("order_stop_id").references(() => orderStops.id, { onDelete: "cascade" }),
    customerId: integer("customer_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "cascade" }),
    driverId: integer("driver_id").references(() => users.id, { onDelete: "cascade" }),
    targetType: varchar("target_type", { length: 20 }).notNull(),
    rating: integer("rating").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("order_ratings_order_store_idx")
      .on(table.parentOrderId, table.storeId)
      .where(sql`${table.targetType} = 'store'`),
    uniqueIndex("order_ratings_order_driver_idx")
      .on(table.parentOrderId, table.driverId)
      .where(sql`${table.targetType} = 'driver'`),
  ],
);

export const orderIssues = pgTable("order_issues", {
  id: serial("id").primaryKey(),
  parentOrderId: integer("parent_order_id")
    .notNull()
    .references(() => parentOrders.id, { onDelete: "cascade" }),
  orderStopId: integer("order_stop_id").references(() => orderStops.id, { onDelete: "set null" }),
  customerId: integer("customer_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  issueType: varchar("issue_type", { length: 30 }).notNull(),
  description: text("description").notNull(),
  photoUrl: text("photo_url"),
  status: varchar("status", { length: 30 }).notNull().default("open"),
  /** What the admin told the customer, shown on the customer's own screen. */
  adminReply: text("admin_reply"),
  /** When that reply was written, so the customer can tell an answer from the original report. */
  repliedAt: timestamp("replied_at", { withTimezone: true }),
  adminNote: text("admin_note"),
  resolvedByAdminId: integer("resolved_by_admin_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
