import { sql } from "drizzle-orm";
import {
  boolean,
  check,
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
import { orderStops, parentOrders } from "./orders.ts";
import { stores } from "./stores.ts";
import { users } from "./users.ts";

export const platformSettings = pgTable("platform_settings", {
  id: integer("id").primaryKey().default(1),
  minOrderEnabled: boolean("min_order_enabled").notNull().default(false),
  minOrderAmountPiasters: integer("min_order_amount_piasters").default(5000),
  maxOrderEnabled: boolean("max_order_enabled").notNull().default(false),
  maxOrderAmountPiasters: integer("max_order_amount_piasters"),
  extraStoreFeePiasters: integer("extra_store_fee_piasters").notNull().default(1000),
  maxStoresPerOrder: integer("max_stores_per_order").notNull().default(4),
  fallbackCommissionBps: integer("fallback_commission_bps").notNull().default(1000),
  /** How long a store has to answer a stop before the stop counts as rejected. */
  storeSlaMinutes: integer("store_sla_minutes").notNull().default(5),
  /** How long the customer has to answer one item decision before it refunds itself. */
  substitutionDecisionMinutes: integer("substitution_decision_minutes").notNull().default(10),
  /** How many stores one slot of an order may be moved through before the part is dropped. */
  storeReplacementAttempts: integer("store_replacement_attempts").notNull().default(2),
  /** Minutes after a driver is given an order before his company is told he has collected nothing. */
  driverPickupNudgeMinutes: integer("driver_pickup_nudge_minutes").notNull().default(20),
  geofenceSoftMeters: integer("geofence_soft_meters").notNull().default(200),
  geofenceHardMeters: integer("geofence_hard_meters").notNull().default(3000),
  autoBanFailedCodThreshold: integer("auto_ban_failed_cod_threshold").notNull().default(2),
  showDeliveryFeeBeforeCart: boolean("show_delivery_fee_before_cart").notNull().default(false),
  baseDeliveryMinutes: integer("base_delivery_minutes").notNull().default(25),
  extraStopDeliveryMinutes: integer("extra_stop_delivery_minutes").notNull().default(12),
  /** Extra minutes added to actual road ETA to form the upper bound of the delivery time range. */
  deliveryTimeBufferMinutes: integer("delivery_time_buffer_minutes").notNull().default(10),
  maxStoreDistanceKm: doublePrecision("max_store_distance_km"),
  /** Days an archived store product is kept before the purge removes it for good. */
  archivedProductRetentionDays: integer("archived_product_retention_days").notNull().default(30),
  /**
   * What the customer app shows on its support screen. Public by design, and null until the platform
   * fills one in; nothing else in this row is public.
   */
  supportPhone: varchar("support_phone", { length: 20 }),
  supportWhatsapp: varchar("support_whatsapp", { length: 20 }),
  supportEmail: varchar("support_email", { length: 160 }),
  termsUrl: text("terms_url"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A shipping company's declaration that it has handed the platform the money it owes: the
 * commission accrued on its deliveries plus any customer debt its drivers collected, up to the
 * moment the claim was submitted. The admin accepts it when the money actually arrived and rejects
 * it when it did not, with a reason. A rejected claim stays as history and the company submits a
 * new one; the period it names is the Cairo week of the oldest row it covers, so a claim that spans
 * several weeks reports where it starts.
 */
export const shippingCompanyCommissionClaims = pgTable(
  "shipping_company_commission_claims",
  {
    id: serial("id").primaryKey(),
    shippingCompanyId: integer("shipping_company_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** Cairo week of the oldest ledger row the claim covers. */
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    /** End of the Cairo week in which the claim was submitted. */
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    /** Computed by the server from the ledger; never taken from the client. */
    claimedAmountPiasters: integer("claimed_amount_piasters").notNull(),
    entryCount: integer("entry_count").notNull(),
    /** Highest financial_ledger.id the claim covers, so a later row can never ride along. */
    ledgerWatermarkId: integer("ledger_watermark_id").notNull(),
    status: varchar("status", { length: 20 }).notNull().default("pending"),
    /** The company's own reference, such as a bank transfer number. */
    referenceNote: text("reference_note"),
    submittedBy: integer("submitted_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    reviewedBy: integer("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "shipping_company_commission_claims_valid_period",
      sql`${table.periodStart} < ${table.periodEnd}`,
    ),
    // One open claim per company: a second submission while the first waits is a mistake, not a
    // second payment.
    uniqueIndex("shipping_company_commission_claims_pending_uq")
      .on(table.shippingCompanyId)
      .where(sql`${table.status} = 'pending'`),
    index("shipping_company_commission_claims_company_idx").on(
      table.shippingCompanyId,
      table.status,
      table.submittedAt,
    ),
  ],
);

export const financialLedger = pgTable(
  "financial_ledger",
  {
    id: serial("id").primaryKey(),
    parentOrderId: integer("parent_order_id").references(() => parentOrders.id, {
      onDelete: "set null",
    }),
    orderStopId: integer("order_stop_id").references(() => orderStops.id, {
      onDelete: "set null",
    }),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "set null" }),
    driverId: integer("driver_id").references(() => users.id, { onDelete: "set null" }),
    customerId: integer("customer_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * The shipping company this entry belongs to, frozen when the row is written.
     * delivery_fee_accrued: the company that earned the fee (its revenue).
     * commission_accrued: the company whose delivery earned the platform its commission (attribution).
     * Null for platform-wide entries and for deliveries made before companies existed.
     */
    shippingCompanyId: integer("shipping_company_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /**
     * The claim that settled this row, set when the admin accepts it. NULL means the row is still
     * outstanding for its shipping company. Every row of one claim carries the same id.
     */
    commissionClaimId: integer("commission_claim_id").references(
      () => shippingCompanyCommissionClaims.id,
      { onDelete: "set null" },
    ),
    accountScope: varchar("account_scope", { length: 30 }).notNull(),
    entryType: varchar("entry_type", { length: 40 }).notNull(),
    amountPiasters: integer("amount_piasters").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("financial_ledger_claim_created_idx").on(table.commissionClaimId, table.createdAt),
    index("financial_ledger_shipping_company_idx").on(table.shippingCompanyId, table.createdAt),
  ],
);
