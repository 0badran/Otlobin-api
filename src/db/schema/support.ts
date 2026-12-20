import {
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { orderStops, parentOrders } from "./orders.ts";
import { stores } from "./stores.ts";
import { users } from "./users.ts";

export const orderRatings = pgTable("order_ratings", {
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
});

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
