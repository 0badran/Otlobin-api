import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  CUSTOMER_DISPLAY_STATUSES,
  OTP_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  type CustomerDisplayStatus,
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
import {
  computeDeliveryFees,
  computeEstimatedDeliveryMinutes,
  determineAutoResolutionMode,
} from "./pricing.service.ts";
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

export function isOrderSelfCancellable(order: {
  selfCancelLockedAt: Date | null;
  status: string;
}): boolean {
  return order.selfCancelLockedAt === null && !NON_CANCELLABLE_PARENT_STATUSES.has(order.status);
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
    throw notFound("Order not found");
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
 * Note: ready_for_driver, driver_assigned, and in_pickup all map to preparing_order.
 */
export function getCustomerDisplayStatus(status: string): CustomerDisplayStatus {
  switch (status) {
    case PARENT_ORDER_STATUSES.AWAITING_STORES:
      return CUSTOMER_DISPLAY_STATUSES.AWAITING_STORES;
    case PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION:
      return CUSTOMER_DISPLAY_STATUSES.ACTION_REQUIRED;
    case PARENT_ORDER_STATUSES.READY_FOR_DRIVER:
    case PARENT_ORDER_STATUSES.DRIVER_ASSIGNED:
    case PARENT_ORDER_STATUSES.IN_PICKUP:
      return CUSTOMER_DISPLAY_STATUSES.PREPARING_ORDER;
    case PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY:
      return CUSTOMER_DISPLAY_STATUSES.OUT_FOR_DELIVERY;
    case PARENT_ORDER_STATUSES.DELIVERED:
      return CUSTOMER_DISPLAY_STATUSES.DELIVERED;
    case PARENT_ORDER_STATUSES.RETURNING:
      return CUSTOMER_DISPLAY_STATUSES.RETURNING;
    case PARENT_ORDER_STATUSES.RETURNED:
      return CUSTOMER_DISPLAY_STATUSES.RETURNED;
    case PARENT_ORDER_STATUSES.CANCELLED:
    default:
      return CUSTOMER_DISPLAY_STATUSES.CANCELLED;
  }
}

export interface SyncOrderOptions {
  actorUserId?: number;
  actorRole?: string;
  extendCustomerWindow?: boolean;
  note?: string;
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
  const pendingCustomerStops = stops.filter((s) => s.customerResolutionPending);
  const readyActiveStops = activeStops.filter(
    (s) => s.status === STOP_STATUSES.ACCEPTED || s.status === STOP_STATUSES.PICKED_UP || s.status === STOP_STATUSES.DRIVER_ARRIVED,
  );

  let nextStatus: ParentOrderStatus = order.status as ParentOrderStatus;
  let nextCustomerDecisionExpiresAt = order.customerDecisionExpiresAt;
  let nextAutoResolutionMode = order.autoResolutionMode;
  let nextCancelledAt = order.cancelledAt;

  // Only perform pre-dispatch / post-accept recalculation transitions for pre-pickup orders.
  const preDeliveryStatuses = new Set<string>([
    PARENT_ORDER_STATUSES.AWAITING_STORES,
    PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION,
    PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
    PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
    PARENT_ORDER_STATUSES.IN_PICKUP,
  ]);

  if (preDeliveryStatuses.has(order.status)) {
    if (pendingCustomerStops.length > 0) {
      nextStatus = PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION;
      const nonEmptyRemainingCount = activeStops.filter((s) => s.subtotalPiasters > 0).length;
      nextAutoResolutionMode = determineAutoResolutionMode({
        originalSubtotalPiasters: order.originalSubtotalPiasters,
        remainingSubtotalPiasters: subtotalPiasters,
        deliveryFeePiasters: fees.totalDeliveryFeePiasters,
        droppedStoreCount: droppedStops.length,
        activeRemainingStopsCount: nonEmptyRemainingCount,
        autoProceedMinRatioPercent: settings.autoProceedMinRatioPercent,
        requireManualConfirmOnStoreDrop: settings.requireManualConfirmOnStoreDrop,
      });
      if (options.extendCustomerWindow || !order.customerDecisionExpiresAt) {
        const baseNow = options.now ?? new Date();
        nextCustomerDecisionExpiresAt = new Date(
          baseNow.getTime() + settings.customerDecisionMinutes * 60 * 1000,
        );
      }
    } else if (pendingStoreStops.length > 0) {
      // Return to awaiting_stores when customer resolved one stop while another store is still reviewing.
      nextStatus = PARENT_ORDER_STATUSES.AWAITING_STORES;
      nextCustomerDecisionExpiresAt = null;
      nextAutoResolutionMode = null;
    } else if (readyActiveStops.length > 0 && subtotalPiasters > 0) {
      if (
        order.status === PARENT_ORDER_STATUSES.AWAITING_STORES ||
        order.status === PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION
      ) {
        nextStatus = PARENT_ORDER_STATUSES.READY_FOR_DRIVER;
      } else if (
        activeStops.every((s) => s.status === STOP_STATUSES.PICKED_UP) &&
        (order.status === PARENT_ORDER_STATUSES.IN_PICKUP ||
          order.status === PARENT_ORDER_STATUSES.DRIVER_ASSIGNED)
      ) {
        nextStatus = PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY;
      }
      nextCustomerDecisionExpiresAt = null;
      nextAutoResolutionMode = null;
    } else {
      nextStatus = PARENT_ORDER_STATUSES.CANCELLED;
      nextCustomerDecisionExpiresAt = null;
      nextAutoResolutionMode = null;
      nextCancelledAt = new Date();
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
      autoResolutionMode: nextAutoResolutionMode,
      customerDecisionExpiresAt: nextCustomerDecisionExpiresAt,
      cancelledAt: nextCancelledAt,
      estimatedDeliveryAt:
        activeStops.length > 0
          ? new Date(now.getTime() + computeEstimatedDeliveryMinutes(activeStops.length) * 60 * 1000)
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
