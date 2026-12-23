import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { deliveryAreas } from "./delivery-zones.ts";

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    phone: varchar("phone", { length: 20 }).unique(),
    email: varchar("email", { length: 160 }).unique(),
    googleSub: varchar("google_sub", { length: 255 }).unique(),
    appleSub: varchar("apple_sub", { length: 255 }).unique(),
    avatarUrl: text("avatar_url"),
    name: varchar("name", { length: 120 }).notNull(),
    passwordHash: varchar("password_hash", { length: 255 }),
    role: varchar("role", { length: 30 }).notNull(),
  /**
   * True while the account still signs in with the password it was created with (a driver's phone
   * number). Set to false by the first password change. Informational only: nothing is gated on it.
   */
  hasDefaultPassword: boolean("has_default_password").notNull().default(false),
    tokenVersion: integer("token_version").notNull().default(1),
    isActive: boolean("is_active").notNull().default(true),
    isBanned: boolean("is_banned").notNull().default(false),
    isCodBlocked: boolean("is_cod_blocked").notNull().default(false),
    failedCodCount: integer("failed_cod_count").notNull().default(0),
    unpaidDebtPiasters: integer("unpaid_debt_piasters").notNull().default(0),
    banReason: text("ban_reason"),
    bannedAt: timestamp("banned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    companyName: varchar("company_name", { length: 160 }),
    shippingCompanyId: integer("shipping_company_id").references(
      (): AnyPgColumn => users.id,
      { onDelete: "restrict" },
    ),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("users_shipping_company_idx").on(table.shippingCompanyId),
    check(
      "users_company_name_required",
      sql`${table.role} <> 'shipping_company' OR ${table.companyName} IS NOT NULL`,
    ),
    /**
     * A driver always works for one shipping company. Other roles have no company, so the column
     * stays nullable and only drivers are held to it.
     */
    check(
      "users_driver_requires_company",
      sql`${table.role} <> 'driver' OR ${table.shippingCompanyId} IS NOT NULL`,
    ),
    check(
      "users_non_customer_phone_required",
      sql`${table.role} = 'customer' OR ${table.phone} IS NOT NULL`,
    ),
  ],
);

export const refreshTokens = pgTable("refresh_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: varchar("token_hash", { length: 128 }).notNull().unique(),
  deviceLabel: varchar("device_label", { length: 120 }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const deviceTokens = pgTable(
  "device_tokens",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: integer("session_id").references(() => refreshTokens.id, {
      onDelete: "set null",
    }),
    token: text("token").notNull(),
    platform: varchar("platform", { length: 20 }).notNull().default("android"),
    isActive: boolean("is_active").notNull().default(true),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("device_tokens_user_token_idx").on(table.userId, table.token)],
);

export const otpCodes = pgTable("otp_codes", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 160 }).notNull(),
  codeHash: varchar("code_hash", { length: 128 }).notNull(),
  purpose: varchar("purpose", { length: 30 }).notNull().default("auth"),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const addresses = pgTable("addresses", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  areaId: integer("area_id")
    .notNull()
    .references(() => deliveryAreas.id, { onDelete: "restrict" }),
  label: varchar("label", { length: 60 }).notNull(),
  street: varchar("street", { length: 255 }).notNull(),
  building: varchar("building", { length: 60 }),
  floor: varchar("floor", { length: 20 }),
  apartment: varchar("apartment", { length: 20 }),
  landmark: varchar("landmark", { length: 255 }),
  phone: varchar("phone", { length: 20 }).notNull(),
  secondaryPhone: varchar("secondary_phone", { length: 20 }),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const driverProfiles = pgTable("driver_profiles", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  vehicleType: varchar("vehicle_type", { length: 30 }).notNull().default("motorcycle"),
  isAvailable: boolean("is_available").notNull().default(false),
  currentLat: doublePrecision("current_lat"),
  currentLng: doublePrecision("current_lng"),
  lastLocationAt: timestamp("last_location_at", { withTimezone: true }),
  /** Optional profile photo, stored through the same image pipeline as product and issue photos. */
  photoUrl: text("photo_url"),
  /** Optional date of birth. The age is derived from it, so it never goes stale. */
  birthDate: date("birth_date", { mode: "string" }),
});
