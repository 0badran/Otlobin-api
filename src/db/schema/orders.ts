import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { products, productVariants } from "./catalog.ts";
import { deliveryAreas, deliveryZones } from "./delivery-zones.ts";
import { stores } from "./stores.ts";
import { users } from "./users.ts";

export interface AddressSnapshot {
  areaId: number;
  areaNameAr: string;
  zoneId: number;
  zoneNameAr: string;
  label: string;
  street: string;
  building?: string | null;
  floor?: string | null;
  apartment?: string | null;
  landmark?: string | null;
  phone: string;
  secondaryPhone?: string | null;
  lat: number;
  lng: number;
}

/** One line of the cart a checkout was placed with, as the retry check compares it. */
export interface CheckoutIdempotencyLine {
  variantId: number;
  quantity: number;
  notes: string | null;
}

/** What one checkout attempt asked for. A key that comes back with anything else is a different order. */
export interface CheckoutIdempotencyPayload {
  addressId: number;
  substitutionPreference: string;
  items: CheckoutIdempotencyLine[];
}

export const parentOrders = pgTable("parent_orders", {
  id: serial("id").primaryKey(),
  orderNumber: varchar("order_number", { length: 30 }).notNull().unique(),
  customerId: integer("customer_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  driverId: integer("driver_id").references(() => users.id, { onDelete: "set null" }),
  /**
   * When the driver holding this order was given it. The no-pickup nudge counts from here, not from
   * the order's creation: an order can sit unclaimed for a while before a company takes it, and
   * that wait is not the driver's.
   */
  driverAssignedAt: timestamp("driver_assigned_at", { withTimezone: true }),
  /**
   * When the company was told that its driver still has not collected anything. The stamp is what
   * makes the nudge fire once per assignment; a reassignment clears it.
   */
  driverNoPickupNotifiedAt: timestamp("driver_no_pickup_notified_at", { withTimezone: true }),
  deliveryZoneId: integer("delivery_zone_id")
    .notNull()
    .references(() => deliveryZones.id, { onDelete: "restrict" }),
  deliveryAreaId: integer("delivery_area_id")
    .notNull()
    .references(() => deliveryAreas.id, { onDelete: "restrict" }),
  addressSnapshot: jsonb("address_snapshot").$type<AddressSnapshot>().notNull(),
  status: varchar("status", { length: 40 }).notNull().default("awaiting_stores"),
  /**
   * What the customer chose at checkout for an item a store cannot supply: refund (default) or
   * substitute. Stored once here so no store answer ever turns into a follow-up question.
   */
  substitutionPreference: varchar("substitution_preference", { length: 20 })
    .notNull()
    .default("refund"),
  stopsCount: integer("stops_count").notNull(),
  originalSubtotalPiasters: integer("original_subtotal_piasters").notNull(),
  subtotalPiasters: integer("subtotal_piasters").notNull(),
  baseDeliveryFeePiasters: integer("base_delivery_fee_piasters").notNull(),
  extraStopsFeePiasters: integer("extra_stops_fee_piasters").notNull(),
  appliedDebtPiasters: integer("applied_debt_piasters").notNull().default(0),
  totalCustomerDuePiasters: integer("total_customer_due_piasters").notNull(),
  totalDriverPayStoresPiasters: integer("total_driver_pay_stores_piasters").notNull(),
  totalPlatformCommissionPiasters: integer("total_platform_commission_piasters").notNull(),
  selfCancelLockedAt: timestamp("self_cancel_locked_at", { withTimezone: true }),
  estimatedDeliveryAt: timestamp("estimated_delivery_at", { withTimezone: true }),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  /**
   * When the customer said the order reached him. The delivery the driver records is the authoritative
   * one, so this stamp is optional and gates nothing: an order is delivered whether or not it was
   * confirmed. It moves no money either, since the commission was recorded at delivery.
   */
  customerConfirmedAt: timestamp("customer_confirmed_at", { withTimezone: true }),
  /**
   * The company's own record that it received this order's money. It is not a gate: the commission
   * is outstanding from the moment the order is delivered, whether or not this was set.
   */
  collectionConfirmedAt: timestamp("collection_confirmed_at", { withTimezone: true }),
  collectionConfirmedBy: integer("collection_confirmed_by").references(() => users.id, {
    onDelete: "set null",
  }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancelReason: text("cancel_reason"),
  /**
   * The app's key for one checkout attempt. A retry with the same key answers with the order that was
   * already placed instead of placing a second one, and the key is unique per customer.
   */
  idempotencyKey: varchar("idempotency_key", { length: 100 }),
  /** What that attempt asked for, so a key reused for a different order can be told apart. */
  idempotencyPayload: jsonb("idempotency_payload").$type<CheckoutIdempotencyPayload>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("parent_orders_customer_idempotency_idx")
    .on(table.customerId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} is not null`),
]);

export const orderStops = pgTable("order_stops", {
  id: serial("id").primaryKey(),
  parentOrderId: integer("parent_order_id")
    .notNull()
    .references(() => parentOrders.id, { onDelete: "cascade" }),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "restrict" }),
  stopCode: varchar("stop_code", { length: 40 }).notNull().unique(),
  sequenceOrder: integer("sequence_order").notNull(),
  status: varchar("status", { length: 40 }).notNull().default("awaiting_store"),
  customerResolutionPending: boolean("customer_resolution_pending").notNull().default(false),
  originalSubtotalPiasters: integer("original_subtotal_piasters").notNull(),
  subtotalPiasters: integer("subtotal_piasters").notNull(),
  commissionPiasters: integer("commission_piasters").notNull(),
  driverPayStorePiasters: integer("driver_pay_store_piasters").notNull(),
  /**
   * When the store first opened this stop. The one-minute reminder exists to wake a store that has
   * not looked yet, so a stop that has been opened is left alone.
   */
  storeViewedAt: timestamp("store_viewed_at", { withTimezone: true }),
  reminder1mSentAt: timestamp("reminder_1m_sent_at", { withTimezone: true }),
  reminder3mSentAt: timestamp("reminder_3m_sent_at", { withTimezone: true }),
  slaDeadlineAt: timestamp("sla_deadline_at", { withTimezone: true }).notNull(),
  respondedAt: timestamp("responded_at", { withTimezone: true }),
  driverArrivedAt: timestamp("driver_arrived_at", { withTimezone: true }),
  isOutOfGeofence: boolean("is_out_of_geofence").notNull().default(false),
  arrivalDistanceMeters: integer("arrival_distance_meters"),
  pickedUpAt: timestamp("picked_up_at", { withTimezone: true }),
  returnedAt: timestamp("returned_at", { withTimezone: true }),
  cancelReason: text("cancel_reason"),
  /**
   * Why this stop left the order, as a code rather than prose, so the money can follow the fault.
   * One of STOP_CANCEL_REASONS.
   */
  cancelReasonCode: varchar("cancel_reason_code", { length: 30 }),
  /**
   * How many automatic store searches this slot of the order has used. A rejected stop is replaced
   * by a new stop at another store carrying the same items; the cap keeps a shop that keeps failing
   * from bouncing around the category.
   */
  replacementAttempt: integer("replacement_attempt").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderStopId: integer("order_stop_id")
    .notNull()
    .references(() => orderStops.id, { onDelete: "cascade" }),
  productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
  variantId: integer("variant_id").references(() => productVariants.id, { onDelete: "set null" }),
  masterProductIdSnapshot: integer("master_product_id_snapshot"),
  barcodeSnapshot: varchar("barcode_snapshot", { length: 64 }),
  productNameSnapshot: varchar("product_name_snapshot", { length: 200 }).notNull(),
  variantLabelSnapshot: varchar("variant_label_snapshot", { length: 80 }).notNull(),
  unitTypeSnapshot: varchar("unit_type_snapshot", { length: 20 }).notNull(),
  quantity: integer("quantity").notNull(),
  notes: text("notes"),
  unitPricePiasters: integer("unit_price_piasters").notNull(),
  finalUnitPricePiasters: integer("final_unit_price_piasters").notNull(),
  totalPricePiasters: integer("total_price_piasters").notNull(),
  commissionRateBpsSnapshot: integer("commission_rate_bps_snapshot").notNull(),
  commissionPiasters: integer("commission_piasters").notNull(),
  isRemovedByStore: boolean("is_removed_by_store").notNull().default(false),
  /** True once a substitute was accepted for this line; the row's price is what the customer pays. */
  isSubstituted: boolean("is_substituted").notNull().default(false),
});

/**
 * One item a store could not supply, with what the platform did about it. Written for every
 * shortage, whichever answer produced it, so a decision is never guessed from the line's final
 * state: `pending` exists only for the ask preference and always resolves into applied or refunded,
 * at the customer's answer or when the ten-minute window runs out, whichever comes first.
 */
export const orderItemSubstitutions = pgTable(
  "order_item_substitutions",
  {
    id: serial("id").primaryKey(),
    parentOrderId: integer("parent_order_id")
      .notNull()
      .references(() => parentOrders.id, { onDelete: "cascade" }),
    orderStopId: integer("order_stop_id")
      .notNull()
      .references(() => orderStops.id, { onDelete: "cascade" }),
    orderItemId: integer("order_item_id")
      .notNull()
      .references(() => orderItems.id, { onDelete: "cascade" }),
    /** The preference the order carried when the shortage was reported. */
    preference: varchar("preference", { length: 20 }).notNull(),
    status: varchar("status", { length: 20 }).notNull().default("pending"),
    substituteProductId: integer("substitute_product_id").references(() => products.id, {
      onDelete: "set null",
    }),
    substituteVariantId: integer("substitute_variant_id").references(() => productVariants.id, {
      onDelete: "set null",
    }),
    substituteNameSnapshot: varchar("substitute_name_snapshot", { length: 200 }),
    substituteUnitPricePiasters: integer("substitute_unit_price_piasters"),
    /** What the customer was charged per unit for the original item. */
    originalUnitPricePiasters: integer("original_unit_price_piasters").notNull(),
    /** What the customer is charged per unit once the substitute is applied: never more. */
    chargedUnitPricePiasters: integer("charged_unit_price_piasters"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("order_item_substitutions_item_idx").on(table.orderItemId),
    index("order_item_substitutions_order_idx").on(table.parentOrderId),
    index("order_item_substitutions_pending_idx").on(table.status, table.expiresAt),
  ],
);

export const orderOtps = pgTable("order_otps", {
  id: serial("id").primaryKey(),
  orderStopId: integer("order_stop_id")
    .notNull()
    .references(() => orderStops.id, { onDelete: "cascade" }),
  driverId: integer("driver_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  otpType: varchar("otp_type", { length: 20 }).notNull(),
  codeHash: varchar("code_hash", { length: 128 }).notNull(),
  codeEncrypted: text("code_encrypted").notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orderStatusHistory = pgTable("order_status_history", {
  id: serial("id").primaryKey(),
  parentOrderId: integer("parent_order_id")
    .notNull()
    .references(() => parentOrders.id, { onDelete: "cascade" }),
  orderStopId: integer("order_stop_id").references(() => orderStops.id, { onDelete: "cascade" }),
  actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  actorRole: varchar("actor_role", { length: 30 }),
  fromStatus: varchar("from_status", { length: 40 }),
  toStatus: varchar("to_status", { length: 40 }).notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
