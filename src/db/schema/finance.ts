import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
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

export const platformSettings = pgTable("platform_settings", {
  id: integer("id").primaryKey().default(1),
  minOrderEnabled: boolean("min_order_enabled").notNull().default(false),
  minOrderAmountPiasters: integer("min_order_amount_piasters").default(5000),
  maxOrderEnabled: boolean("max_order_enabled").notNull().default(false),
  maxOrderAmountPiasters: integer("max_order_amount_piasters"),
  extraStoreFeePiasters: integer("extra_store_fee_piasters").notNull().default(1000),
  maxStoresPerOrder: integer("max_stores_per_order").notNull().default(4),
  fallbackCommissionBps: integer("fallback_commission_bps").notNull().default(1000),
  storeSlaMinutes: integer("store_sla_minutes").notNull().default(5),
  customerDecisionMinutes: integer("customer_decision_minutes").notNull().default(5),
  autoProceedMinRatioPercent: integer("auto_proceed_min_ratio_percent").notNull().default(70),
  requireManualConfirmOnStoreDrop: boolean("require_manual_confirm_on_store_drop")
    .notNull()
    .default(true),
  geofenceSoftMeters: integer("geofence_soft_meters").notNull().default(200),
  geofenceHardMeters: integer("geofence_hard_meters").notNull().default(3000),
  autoBanFailedCodThreshold: integer("auto_ban_failed_cod_threshold").notNull().default(2),
  showDeliveryFeeBeforeCart: boolean("show_delivery_fee_before_cart").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const weeklySettlements = pgTable(
  "weekly_settlements",
  {
    id: serial("id").primaryKey(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    totalOrdersCount: integer("total_orders_count").notNull().default(0),
    totalGrossSalesPiasters: bigint("total_gross_sales_piasters", { mode: "number" })
      .notNull()
      .default(0),
    totalPlatformCommissionPiasters: bigint("total_platform_commission_piasters", { mode: "number" })
      .notNull()
      .default(0),
    totalCustomerDebtCollectedPiasters: bigint("total_customer_debt_collected_piasters", {
      mode: "number",
    })
      .notNull()
      .default(0),
    netDueToPlatformPiasters: bigint("net_due_to_platform_piasters", { mode: "number" })
      .notNull()
      .default(0),
    status: varchar("status", { length: 20 }).notNull().default("open"),
    settledByAdminId: integer("settled_by_admin_id").references(() => users.id, {
      onDelete: "set null",
    }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("weekly_settlements_valid_period", sql`${table.periodStart} < ${table.periodEnd}`)],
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
    settlementId: integer("settlement_id").references(() => weeklySettlements.id, {
      onDelete: "set null",
    }),
    /**
     * How many settlement periods have closed with this row deliberately left out because its
     * collection was not approved yet. One carry is allowed: a second close refuses while the row
     * is still unapproved, so a company has at most two periods to hand the cash over.
     */
    carryCount: integer("carry_count").notNull().default(0),
    /** When the row was last carried, for the admin screen. */
    carriedAt: timestamp("carried_at", { withTimezone: true }),
    accountScope: varchar("account_scope", { length: 30 }).notNull(),
    entryType: varchar("entry_type", { length: 40 }).notNull(),
    amountPiasters: integer("amount_piasters").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("financial_ledger_settlement_created_idx").on(table.settlementId, table.createdAt),
    index("financial_ledger_shipping_company_idx").on(table.shippingCompanyId, table.createdAt),
  ],
);
