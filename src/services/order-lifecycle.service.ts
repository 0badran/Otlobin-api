import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  CUSTOMER_DISPLAY_STATUSES,
  CUSTOMER_ORDER_FILTERS,
  CUSTOMER_TIMELINE_STATUSES,
  GOODS_TAKEN_STOP_STATUSES,
  OTP_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  type CustomerDisplayStatus,
  type CustomerOrderFilter,
  type CustomerTimelineStatus,
  type OtpType,
  type ParentOrderStatus,
} from "../config/constants.ts";
import { type DbOrTx, type DbTransaction } from "../db/index.ts";
import {
  deliveryZones,
  orderOtps,
  orderStatusHistory,
  orderStops,
  parentOrders,
  stores,
  users,
} from "../db/schema/index.ts";
import { getPlatformSettingsRow } from "./cart-pricing.service.ts";
import { verifyOtpHash } from "./otp.service.ts";
import { computeDeliveryFees, computeEstimatedDeliveryMinutes } from "./pricing.service.ts";
import { badRequest, notFound } from "../utils/errors.ts";

export const DROPPED_STOP_STATUSES = new Set<string>([
  STOP_STATUSES.REJECTED,
  STOP_STATUSES.TIMED_OUT,
  STOP_STATUSES.EMERGENCY_CANCELLED,
  STOP_STATUSES.CUSTOMER_CANCELLED,
  STOP_STATUSES.RETURNED,
]);

export function isStopDropped(status: string): boolean {
  return DROPPED_STOP_STATUSES.has(status);
}

export const NON_CANCELLABLE_PARENT_STATUSES = new Set<string>([
  PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
  PARENT_ORDER_STATUSES.DELIVERED,
  PARENT_ORDER_STATUSES.RETURNING,
  PARENT_ORDER_STATUSES.RETURNED,
  PARENT_ORDER_STATUSES.CANCELLED,
]);

export function isOrderSelfCancellable(
  order: {
    selfCancelLockedAt: Date | null;
    status: string;
  },
  stops?: ReadonlyArray<{ status: string }>,
): boolean {
  if (order.selfCancelLockedAt !== null) {
    return false;
  }
  if (order.status !== PARENT_ORDER_STATUSES.AWAITING_STORES) {
    return false;
  }
  if (
    stops?.some(
      (s) =>
        s.status === STOP_STATUSES.ACCEPTED ||
        s.status === STOP_STATUSES.DRIVER_ARRIVED ||
        (GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(s.status),
    )
  ) {
    return false;
  }
  return true;
}

export async function getCustomerOrderOrThrow(
  executor: DbOrTx,
  customerId: number,
  orderId: number,
  options: { forUpdate?: boolean } = {},
) {
  const query = executor
    .select()
    .from(parentOrders)
    .where(and(eq(parentOrders.id, orderId), eq(parentOrders.customerId, customerId)));
  const [order] = options.forUpdate ? await query.for("update") : await query;
  if (!order) {
    throw notFound("الطلب غير موجود");
  }
  return order;
}

export async function revokePendingStopPickupOtps(
  executor: DbOrTx,
  stopIds: number[],
  options: { now?: Date; onlyUnverified?: boolean } = {},
): Promise<void> {
  if (stopIds.length === 0) {
    return;
  }
  const now = options.now ?? new Date();
  const conditions = [
    inArray(orderOtps.orderStopId, stopIds),
    eq(orderOtps.otpType, OTP_TYPES.PICKUP),
  ];
  if (options.onlyUnverified) {
    conditions.push(isNull(orderOtps.verifiedAt));
  }
  await executor.update(orderOtps).set({ revokedAt: now }).where(and(...conditions));
}

/**
 * Maps internal parent order status to the simplified customer tracking status.
 * Note: awaiting_stores, ready_for_driver, driver_assigned, and in_pickup all map to preparing_order.
 * Operational return states (returning, returned) are presented as cancelled to the customer.
 */
export function getCustomerDisplayStatus(status: string): CustomerDisplayStatus {
  switch (status) {
    case PARENT_ORDER_STATUSES.AWAITING_STORES:
    case PARENT_ORDER_STATUSES.READY_FOR_DRIVER:
    case PARENT_ORDER_STATUSES.DRIVER_ASSIGNED:
    case PARENT_ORDER_STATUSES.IN_PICKUP:
      return CUSTOMER_DISPLAY_STATUSES.PREPARING_ORDER;
    case PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY:
      return CUSTOMER_DISPLAY_STATUSES.OUT_FOR_DELIVERY;
    case PARENT_ORDER_STATUSES.DELIVERED:
      return CUSTOMER_DISPLAY_STATUSES.DELIVERED;
    case PARENT_ORDER_STATUSES.RETURNING:
    case PARENT_ORDER_STATUSES.RETURNED:
    case PARENT_ORDER_STATUSES.CANCELLED:
    default:
      return CUSTOMER_DISPLAY_STATUSES.CANCELLED;
  }
}

/**
 * Maps internal parent order status to the customer tracking timeline status.
 * Returns null for statuses that are omitted from the customer timeline (e.g. awaiting_stores).
 */
export function getCustomerTimelineStatus(status: string): CustomerTimelineStatus | null {
  switch (status) {
    case PARENT_ORDER_STATUSES.AWAITING_STORES:
      return null;
    case PARENT_ORDER_STATUSES.READY_FOR_DRIVER:
    case PARENT_ORDER_STATUSES.DRIVER_ASSIGNED:
    case PARENT_ORDER_STATUSES.IN_PICKUP:
      return CUSTOMER_TIMELINE_STATUSES.PREPARING_ORDER;
    case PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY:
      return CUSTOMER_TIMELINE_STATUSES.OUT_FOR_DELIVERY;
    case PARENT_ORDER_STATUSES.DELIVERED:
      return CUSTOMER_TIMELINE_STATUSES.DELIVERED;
    case PARENT_ORDER_STATUSES.RETURNING:
    case PARENT_ORDER_STATUSES.RETURNED:
    case PARENT_ORDER_STATUSES.CANCELLED:
      return CUSTOMER_TIMELINE_STATUSES.CANCELLED;
    default:
      return null;
  }
}

/**
 * Explicit mapping from each customer order history filter tab to the internal parent order
 * statuses it includes.
 */
export const CUSTOMER_ORDER_FILTER_STATUSES: Record<
  CustomerOrderFilter,
  readonly ParentOrderStatus[]
> = {
  [CUSTOMER_ORDER_FILTERS.ACTIVE]: [
    PARENT_ORDER_STATUSES.AWAITING_STORES,
    PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
    PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
    PARENT_ORDER_STATUSES.IN_PICKUP,
    PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
  ],
  [CUSTOMER_ORDER_FILTERS.COMPLETED]: [PARENT_ORDER_STATUSES.DELIVERED],
  [CUSTOMER_ORDER_FILTERS.CANCELLED]: [
    PARENT_ORDER_STATUSES.CANCELLED,
    PARENT_ORDER_STATUSES.RETURNING,
    PARENT_ORDER_STATUSES.RETURNED,
  ],
};

export function getParentStatusesForCustomerFilter(
  filter: CustomerOrderFilter,
): ParentOrderStatus[] {
  return [...CUSTOMER_ORDER_FILTER_STATUSES[filter]];
}

export interface SyncOrderOptions {
  actorUserId?: number;
  actorRole?: string;
  note?: string;
  /** Recorded on the parent order when this sync is what cancelled it. */
  cancelReason?: string;
  now?: Date;
}

/**
 * Recalculates active stop totals, delivery fees (inside the same transaction),
 * and transitions parent_orders state cleanly across multi-stop approvals,
 * partial failures, returning to awaiting_stores, ready_for_driver, or cancelled.
 */
export async function syncParentOrderTotalsAndState(
  tx: DbTransaction,
  parentOrderId: number,
  options: SyncOrderOptions = {},
) {
  const settings = await getPlatformSettingsRow(tx);
  const [order] = await tx
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, parentOrderId));
  if (!order) {
    throw new Error(`Parent order ${parentOrderId} not found`);
  }

  const stops = await tx
    .select()
    .from(orderStops)
    .where(eq(orderStops.parentOrderId, parentOrderId));

  const activeStops = stops.filter((s) => !isStopDropped(s.status));
  const droppedStops = stops.filter(
    (s) =>
      s.status === STOP_STATUSES.REJECTED ||
      s.status === STOP_STATUSES.TIMED_OUT ||
      s.status === STOP_STATUSES.EMERGENCY_CANCELLED,
  );

  const subtotalPiasters = activeStops.reduce((sum, s) => sum + s.subtotalPiasters, 0);
  const totalCommission = activeStops.reduce((sum, s) => sum + s.commissionPiasters, 0);
  const totalDriverPayStores = activeStops.reduce((sum, s) => sum + s.driverPayStorePiasters, 0);

  const [zone] = await tx
    .select()
    .from(deliveryZones)
    .where(eq(deliveryZones.id, order.deliveryZoneId));

  const baseFee = zone ? zone.baseDeliveryFeePiasters : order.baseDeliveryFeePiasters;
  const extraFee = zone?.extraStoreFeePiastersOverride ?? settings.extraStoreFeePiasters;
  const fees = computeDeliveryFees(activeStops.length, baseFee, extraFee);

  const totalCustomerDue =
    activeStops.length > 0
      ? subtotalPiasters + fees.totalDeliveryFeePiasters + order.appliedDebtPiasters
      : 0;

  const pendingStoreStops = stops.filter((s) => s.status === STOP_STATUSES.AWAITING_STORE);
  const readyActiveStops = activeStops.filter(
    (s) => s.status === STOP_STATUSES.ACCEPTED || s.status === STOP_STATUSES.PICKED_UP || s.status === STOP_STATUSES.DRIVER_ARRIVED,
  );

  let nextStatus: ParentOrderStatus = order.status as ParentOrderStatus;
  let nextCancelledAt = order.cancelledAt;
  let nextCancelReason = order.cancelReason;

  // Only perform pre-dispatch / post-accept recalculation transitions for pre-pickup orders.
  const preDeliveryStatuses = new Set<string>([
    PARENT_ORDER_STATUSES.AWAITING_STORES,
    PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
    PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
    PARENT_ORDER_STATUSES.IN_PICKUP,
  ]);

  if (preDeliveryStatuses.has(order.status)) {
    if (pendingStoreStops.length > 0) {
      // A replacement store is still answering, so the order waits on it and nothing else.
      nextStatus = PARENT_ORDER_STATUSES.AWAITING_STORES;
    } else if (readyActiveStops.length > 0 && subtotalPiasters > 0) {
      if (order.status === PARENT_ORDER_STATUSES.AWAITING_STORES) {
        nextStatus = PARENT_ORDER_STATUSES.READY_FOR_DRIVER;
      } else if (
        activeStops.every((s) => s.status === STOP_STATUSES.PICKED_UP) &&
        (order.status === PARENT_ORDER_STATUSES.IN_PICKUP ||
          order.status === PARENT_ORDER_STATUSES.DRIVER_ASSIGNED)
      ) {
        nextStatus = PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY;
      }
    } else {
      // Nothing is left to deliver: the only case where one store failing kills the whole order.
      nextStatus = PARENT_ORDER_STATUSES.CANCELLED;
      nextCancelledAt = new Date();
      nextCancelReason = options.cancelReason ?? "لم يتمكن أي متجر من توفير أصناف الطلب";
    }
  }

  const now = options.now ?? new Date();
  const [updatedOrder] = await tx
    .update(parentOrders)
    .set({
      status: nextStatus,
      stopsCount: activeStops.length,
      subtotalPiasters,
      baseDeliveryFeePiasters: fees.baseDeliveryFeePiasters,
      extraStopsFeePiasters: fees.extraStopsFeePiasters,
      totalCustomerDuePiasters: totalCustomerDue,
      totalDriverPayStoresPiasters: totalDriverPayStores,
      totalPlatformCommissionPiasters: totalCommission,
      cancelledAt: nextCancelledAt,
      cancelReason: nextCancelReason,
      estimatedDeliveryAt:
        activeStops.length > 0
          ? new Date(
              now.getTime() +
                computeEstimatedDeliveryMinutes(
                  activeStops.length,
                  settings.baseDeliveryMinutes,
                  settings.extraStopDeliveryMinutes,
                ) *
                  60 *
                  1000,
            )
          : order.estimatedDeliveryAt,
      updatedAt: now,
    })
    .where(eq(parentOrders.id, parentOrderId))
    .returning();

  if (order.status !== nextStatus) {
    await tx.insert(orderStatusHistory).values({
      parentOrderId,
      actorUserId: options.actorUserId ?? null,
      actorRole: options.actorRole ?? "system",
      fromStatus: order.status,
      toStatus: nextStatus,
      note: options.note ?? null,
    });
  }

  return {
    previousStatus: order.status,
    newStatus: nextStatus,
    order: updatedOrder,
    stops,
    activeStops,
  };
}

/**
 * Verifies an active 4-digit stop OTP (pickup or return), enforcing expiration and 5-attempt lock.
 */
export async function verifyStopOtpRecord(
  tx: DbTransaction,
  stopId: number,
  otpType: OtpType,
  code: string,
  now: Date = new Date(),
) {
  const [otp] = await tx
    .select()
    .from(orderOtps)
    .where(
      and(
        eq(orderOtps.orderStopId, stopId),
        eq(orderOtps.otpType, otpType),
        isNull(orderOtps.verifiedAt),
        isNull(orderOtps.revokedAt),
      ),
    )
    .orderBy(desc(orderOtps.id))
    .limit(1)
    .for("update");

  if (!otp) {
    throw badRequest(`No active ${otpType} OTP for this stop`, "OTP_NOT_FOUND");
  }
  if (otp.expiresAt.getTime() <= now.getTime()) {
    throw badRequest(`${otpType} OTP expired`, "OTP_EXPIRED");
  }
  if (otp.attempts >= 5) {
    throw badRequest(`${otpType} OTP locked due to too many failed attempts`, "OTP_LOCKED");
  }

  const valid = verifyOtpHash(code, `${stopId}:${otpType}`, otp.codeHash);
  if (!valid) {
    await tx
      .update(orderOtps)
      .set({ attempts: otp.attempts + 1 })
      .where(eq(orderOtps.id, otp.id));
    throw badRequest(`Invalid 4-digit ${otpType} code`, "INVALID_OTP");
  }

  await tx.update(orderOtps).set({ verifiedAt: now }).where(eq(orderOtps.id, otp.id));
  return otp;
}

export interface ListReturnedStopsFilters {
  from?: Date;
  to?: Date;
  storeId?: number;
  driverId?: number;
  reason?: string;
  status?: "returning" | "returned";
}

/**
 * Queries returning/returned order stops joined with parent order, store, and driver details.
 * Date filtering uses COALESCE(returned_at, updated_at) on half-open [from, to) so in-transit
 * returning stops remain visible.
 */
export async function listReturnedStops(executor: DbOrTx, filters: ListReturnedStopsFilters = {}) {
  const effectiveDate = sql`coalesce(${orderStops.returnedAt}, ${orderStops.updatedAt})`;
  const conditions = [
    filters.status
      ? eq(orderStops.status, filters.status)
      : inArray(orderStops.status, [STOP_STATUSES.RETURNING, STOP_STATUSES.RETURNED]),
  ];

  if (filters.from) {
    conditions.push(gte(effectiveDate, filters.from));
  }
  if (filters.to) {
    conditions.push(lt(effectiveDate, filters.to));
  }
  if (filters.storeId !== undefined) {
    conditions.push(eq(orderStops.storeId, filters.storeId));
  }
  if (filters.driverId !== undefined) {
    conditions.push(eq(parentOrders.driverId, filters.driverId));
  }
  if (filters.reason !== undefined) {
    conditions.push(eq(orderStops.cancelReason, filters.reason));
  }

  const rows = await executor
    .select({
      stopId: orderStops.id,
      stopCode: orderStops.stopCode,
      orderId: parentOrders.id,
      orderNumber: parentOrders.orderNumber,
      storeId: stores.id,
      storeName: stores.name,
      driverId: users.id,
      driverName: users.name,
      driverPhone: users.phone,
      status: orderStops.status,
      reason: orderStops.cancelReason,
      returnedAt: orderStops.returnedAt,
      returnedAmountPiasters: orderStops.driverPayStorePiasters,
    })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .leftJoin(users, eq(parentOrders.driverId, users.id))
    .where(and(...conditions))
    .orderBy(desc(effectiveDate), desc(orderStops.id));

  return rows.map((row) => ({
    stopId: row.stopId,
    stopCode: row.stopCode,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    store: {
      id: row.storeId,
      name: row.storeName,
    },
    driver:
      row.driverId !== null
        ? {
            id: row.driverId,
            name: row.driverName,
            phone: row.driverPhone,
          }
        : null,
    status: row.status,
    reason: row.reason,
    returnedAt: row.returnedAt,
    returnedAmountPiasters: row.returnedAmountPiasters,
  }));
}
