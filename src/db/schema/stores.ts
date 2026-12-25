import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "./users.ts";

export const storeCategories = pgTable("store_categories", {
  id: serial("id").primaryKey(),
  slug: varchar("slug", { length: 60 }).notNull().unique(),
  nameAr: varchar("name_ar", { length: 120 }).notNull(),
  nameEn: varchar("name_en", { length: 120 }).notNull(),
  iconUrl: text("icon_url"),
  defaultCommissionBps: integer("default_commission_bps").notNull().default(1000),
  allowMultiStop: boolean("allow_multi_stop").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const stores = pgTable("stores", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => storeCategories.id, { onDelete: "restrict" }),
  name: varchar("name", { length: 160 }).notNull(),
  logoUrl: text("logo_url"),
  coverUrl: text("cover_url"),
  phone: varchar("phone", { length: 20 }).notNull(),
  email: varchar("email", { length: 160 }),
  addressText: varchar("address_text", { length: 255 }),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  manualOverride: varchar("manual_override", { length: 20 }).notNull().default("auto"),
  isApproved: boolean("is_approved").notNull().default(false),
  commissionBpsOverride: integer("commission_bps_override"),
  rejectedCount: integer("rejected_count").notNull().default(0),
  timeoutCount: integer("timeout_count").notNull().default(0),
  emergencyCancelCount: integer("emergency_cancel_count").notNull().default(0),
  ratingAvg: doublePrecision("rating_avg").notNull().default(0),
  ratingCount: integer("rating_count").notNull().default(0),
  /**
   * When the admin was last told this store is unreliable. The weekly pass reads it to keep one
   * notification per store per week, so the same shop cannot raise the same alarm every day.
   */
  reliabilityNotifiedAt: timestamp("reliability_notified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const storeUsers = pgTable(
  "store_users",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    staffRole: varchar("staff_role", { length: 30 }).notNull().default("owner"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("store_users_user_store_idx").on(table.userId, table.storeId),
    uniqueIndex("store_users_store_id_idx").on(table.storeId),
    check("store_users_owner_only_check", sql`${table.staffRole} = 'owner'`),
  ],
);

export const storeWorkingHours = pgTable(
  "store_working_hours",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    dayOfWeek: integer("day_of_week").notNull(),
    openTime: varchar("open_time", { length: 5 }).notNull().default("08:00"),
    closeTime: varchar("close_time", { length: 5 }).notNull().default("23:59"),
    isClosedDay: boolean("is_closed_day").notNull().default(false),
  },
  (table) => [uniqueIndex("store_working_hours_store_day_idx").on(table.storeId, table.dayOfWeek)],
);

export const storeSubCategories = pgTable("store_sub_categories", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  nameAr: varchar("name_ar", { length: 120 }).notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
});

export const storeJoinRequests = pgTable("store_join_requests", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => storeCategories.id, { onDelete: "restrict" }),
  name: varchar("name", { length: 160 }).notNull(),
  phone: varchar("phone", { length: 20 }).notNull(),
  email: varchar("email", { length: 160 }),
  addressText: varchar("address_text", { length: 255 }),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  ownerName: varchar("owner_name", { length: 120 }),
  ownerPhone: varchar("owner_phone", { length: 20 }).notNull(),
  ownerPasswordHash: varchar("owner_password_hash", { length: 255 }),
  hasDefaultPassword: boolean("has_default_password").notNull().default(true),
  notes: text("notes"),
  status: varchar("status", { length: 20 }).notNull().default("pending"),
  rejectionReason: text("rejection_reason"),
  reviewedByAdminId: integer("reviewed_by_admin_id").references(() => users.id, {
    onDelete: "set null",
  }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  createdStoreId: integer("created_store_id").references(() => stores.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
