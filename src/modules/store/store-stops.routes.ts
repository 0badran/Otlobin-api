import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  LEDGER_ENTRY_TYPES,
  OTP_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_CANCEL_REASONS,
  STOP_STATUSES,
} from "../../config/constants.ts";
import { db, type DbTransaction } from "../../db/index.ts";
import {
  driverProfiles,
  financialLedger,
  orderItems,
  orderStatusHistory,
  orderStops,
  parentOrders,
  stores,
  users,
} from "../../db/schema/index.ts";
import { stopOtpVerifyLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  announceStopRejection,
  emitAndPushToUser,
  notifyCustomerItemDecisionRequired,
  notifyCustomerItemDecisionResolved,
  notifyCustomerStoreRemoved,
  notifyOrderAvailableForDispatch,
} from "../../services/notification.service.ts";
import { rejectStopWithReplacement } from "../orders/replacement.service.ts";
import {
  applyStopItemUnavailability,
  forceRefundPendingItemsForStop,
  recomputeStopTotals,
  type UnavailabilityOutcome,
} from "../../services/substitution.service.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import {
  isStopDropped,
  listReturnedStops,
  revokePendingStopPickupOtps,
  syncParentOrderTotalsAndState,
  verifyStopOtpRecord,
} from "../../services/order-lifecycle.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import {
  acceptStopBody,
  getStoreId,
  otpBody,
  reasonBody,
  shortageBody,
  stopIdParam,
  storeReturnsQuerySchema,
} from "./store.schema.ts";

export const storeStopsRouter = Router();

function stripStopCommission<T extends { commissionPiasters: number }>(stop: T) {
  const { commissionPiasters: _commission, ...safeStop } = stop;
  return safeStop;
}

function stripItemCommission<
  T extends { commissionPiasters: number; commissionRateBpsSnapshot: number },
>(item: T) {
  const {
    commissionPiasters: _commission,
    commissionRateBpsSnapshot: _rate,
    ...safeItem
  } = item;
  return safeItem;
}

function stripOrderCommission<T extends { totalPlatformCommissionPiasters: number }>(order: T) {
  const { totalPlatformCommissionPiasters: _commission, ...safeOrder } = order;
  return safeOrder;
}

async function lockOwnedStoreStop(tx: DbTransaction, stopId: number, storeId: number) {
  const [stop] = await tx
    .select()
    .from(orderStops)
    .where(and(eq(orderStops.id, stopId), eq(orderStops.storeId, storeId)))
    .for("update");
  if (!stop) throw notFound("Order stop not found");
  return stop;
}

storeStopsRouter.get("/stops", async (req, res) => {
  const storeId = getStoreId(req);
  const stops = await db
    .select({ stop: orderStops, parentOrder: parentOrders })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .where(eq(orderStops.storeId, storeId))
    .orderBy(desc(orderStops.createdAt))
    .limit(50);

  const stopIds = stops.map((s) => s.stop.id);
  const items =
    stopIds.length > 0
      ? await db.select().from(orderItems).where(inArray(orderItems.orderStopId, stopIds))
      : [];

  const driverIds = [
    ...new Set(stops.map((s) => s.parentOrder.driverId).filter((id): id is number => id !== null)),
  ];
  const drivers =
    driverIds.length > 0
      ? await db.select().from(driverProfiles).where(inArray(driverProfiles.userId, driverIds))
      : [];
  const driverMap = new Map(drivers.map((d) => [d.userId, d]));

  res.json({
    stops: stops.map((s) => {
      const driver = s.parentOrder.driverId ? driverMap.get(s.parentOrder.driverId) : null;
      return {
        ...stripStopCommission(s.stop),
        orderNumber: s.parentOrder.orderNumber,
        parentStatus: s.parentOrder.status,
        items: items.filter((i) => i.orderStopId === s.stop.id).map(stripItemCommission),
        driverStatus: s.parentOrder.driverId
          ? {
              assigned: true,
              driverId: s.parentOrder.driverId,
              vehicleType: driver?.vehicleType ?? null,
              currentLat: driver?.currentLat ?? null,
              currentLng: driver?.currentLng ?? null,
              arrivedAt: s.stop.driverArrivedAt,
            }
          : { assigned: false },
      };
    }),
  });
});

/** Tells the customer what happened to each item the store could not supply. */
async function announceItemOutcomes(input: {
  order: typeof parentOrders.$inferSelect;
  storeName: string;
  stopId: number;
  outcome: UnavailabilityOutcome;
}) {
  for (const pending of input.outcome.pending) {
    await notifyCustomerItemDecisionRequired({
      customerId: input.order.customerId,
      parentOrderId: input.order.id,
      orderNumber: input.order.orderNumber,
      stopId: input.stopId,
      substitutionId: pending.substitutionId,
      itemName: pending.itemName,
      storeName: input.storeName,
      substituteName: pending.substituteName,
      substituteUnitPricePiasters: pending.substituteUnitPricePiasters,
      originalUnitPricePiasters: pending.originalUnitPricePiasters,
      expiresAt: pending.expiresAt,
    });
  }

  for (const applied of input.outcome.applied) {
    await notifyCustomerItemDecisionResolved({
      customerId: input.order.customerId,
      parentOrderId: input.order.id,
      orderNumber: input.order.orderNumber,
      itemName: applied.itemName,
      outcome: "substituted",
      chargedUnitPricePiasters: applied.chargedUnitPricePiasters,
      quantity: applied.quantity,
    });
  }

  for (const refunded of input.outcome.refunded) {
    await notifyCustomerItemDecisionResolved({
      customerId: input.order.customerId,
      parentOrderId: input.order.id,
      orderNumber: input.order.orderNumber,
      itemName: refunded.itemName,
      outcome: "refunded",
      chargedUnitPricePiasters: 0,
      quantity: refunded.quantity,
    });
  }
}

/**
 * The store's answer. An empty list is a full acceptance. A list covering half the stop's value or
 * more is not a partial answer at all: the store cannot supply this stop, so the stop is rejected
 * and the platform looks for another store. Below half, the listed items go through the order's
 * stored preference and the rest of the stop is accepted.
 */
/**
 * One stop, as the store opens it. The first look is stamped here and nowhere else: the one-minute
 * reminder is for a store that has not seen the order yet, so opening it is what silences it.
 */
storeStopsRouter.get(
  "/stops/:stopId",
  validate({ params: stopIdParam }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);

    const stop = await db.transaction(async (tx) => {
      const row = await lockOwnedStoreStop(tx, stopId, storeId);
      if (row.storeViewedAt === null) {
        await tx
          .update(orderStops)
          .set({ storeViewedAt: new Date() })
          .where(eq(orderStops.id, stopId));
      }
      const [parent] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, row.parentOrderId));
      const items = await tx.select().from(orderItems).where(eq(orderItems.orderStopId, stopId));
      return {
        ...stripStopCommission(row),
        storeViewedAt: row.storeViewedAt ?? new Date(),
        parentOrder: parent ? stripOrderCommission(parent) : null,
        items: items.map(stripItemCommission),
      };
    });

    res.json({ stop });
  },
);

storeStopsRouter.post(
  "/stops/:stopId/accept",
  validate({ params: stopIdParam, body: acceptStopBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { unavailableItems } = req.body as z.infer<typeof acceptStopBody>;

    const outcome = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.AWAITING_STORE) {
        throw badRequest("Stop is not awaiting store confirmation", "INVALID_STOP_STATE");
      }

      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId))
        .for("update");
      if (!order) throw notFound("Order not found");

      const settings = await getPlatformSettingsRow(tx);
      const now = new Date();
      const [store] = await tx
        .select({ name: stores.name })
        .from(stores)
        .where(eq(stores.id, storeId));
      const storeName = store?.name ?? "";

      if (unavailableItems.length > 0) {
        const items = await tx
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderStopId, stopId));
        const unavailableValue = unavailableItems.reduce((sum, input) => {
          const item = items.find((row) => row.id === input.orderItemId);
          return sum + (item && !item.isRemovedByStore ? item.totalPricePiasters : 0);
        }, 0);

        // Half of the stop or more: this is a rejection wearing a partial answer.
        if (unavailableValue * 2 >= stop.subtotalPiasters) {
          const rejection = await rejectStopWithReplacement(tx, {
            order,
            stop,
            replacementAttempts: settings.storeReplacementAttempts,
            fallbackCommissionBps: settings.fallbackCommissionBps,
            storeSlaMinutes: settings.storeSlaMinutes,
            reason: "Store could not supply half of the stop or more",
            reasonCode: STOP_CANCEL_REASONS.STORE_REJECTED,
            now,
            actorUserId: req.user!.id,
            actorRole: req.user!.role,
          });
          return { kind: "rejected" as const, rejection };
        }
      }

      const unavailability =
        unavailableItems.length > 0
          ? await applyStopItemUnavailability(tx, { order, stop, unavailableItems, now })
          : null;

      await tx
        .update(orderStops)
        .set({ status: STOP_STATUSES.ACCEPTED, respondedAt: now, updatedAt: now })
        .where(eq(orderStops.id, stopId));

      await tx.insert(orderStatusHistory).values({
        parentOrderId: stop.parentOrderId,
        orderStopId: stopId,
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        fromStatus: stop.status,
        toStatus: STOP_STATUSES.ACCEPTED,
        note: unavailability
          ? `Accepted with ${unavailability.applied.length + unavailability.refunded.length + unavailability.pending.length} item(s) unavailable`
          : "Accepted in full",
      });

      await recomputeStopTotals(tx, stopId, now);

      const sync = await syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        now,
      });

      return { kind: "accepted" as const, sync, unavailability, storeName };
    });

    if (outcome.kind === "rejected") {
      await announceStopRejection(outcome.rejection);
      res.json({ order: outcome.rejection.order, rejected: true });
      return;
    }

    if (outcome.unavailability) {
      await announceItemOutcomes({
        order: outcome.sync.order,
        storeName: outcome.storeName,
        stopId,
        outcome: outcome.unavailability,
      });
    }

    if (outcome.sync.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
      await notifyOrderAvailableForDispatch(outcome.sync.order);
      await emitAndPushToUser(
        outcome.sync.order.customerId,
        "order:status_changed",
        { parentOrderId: outcome.sync.order.id, status: outcome.sync.newStatus },
        {
          title: "Otlob In",
          body: `تم تأكيد طلبك ${outcome.sync.order.orderNumber} وجاري تجهيزه`,
        },
      );
    }

    res.json({ order: stripOrderCommission(outcome.sync.order) });
  },
);

/**
 * A shortage after the store accepted, reported item by item with whatever it offers in place of
 * each. The order keeps moving; only the affected lines wait on the customer's stored preference.
 */
storeStopsRouter.post(
  "/stops/:stopId/report-shortage",
  validate({ params: stopIdParam, body: shortageBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { unavailableItems } = req.body as z.infer<typeof shortageBody>;

    const outcome = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (
        stop.status !== STOP_STATUSES.ACCEPTED &&
        stop.status !== STOP_STATUSES.DRIVER_ARRIVED
      ) {
        throw badRequest(
          "A shortage is reported after the store accepted and before the goods leave",
          "INVALID_STOP_STATE",
        );
      }

      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId))
        .for("update");
      if (!order) throw notFound("Order not found");

      const now = new Date();
      const [store] = await tx
        .select({ name: stores.name })
        .from(stores)
        .where(eq(stores.id, storeId));
      const storeName = store?.name ?? "";

      const unavailability = await applyStopItemUnavailability(tx, {
        order,
        stop,
        unavailableItems,
        now,
      });
      const updatedStop = await recomputeStopTotals(tx, stopId, now);

      // Nothing is left at this store: it supplied nothing, so its part comes off the order.
      let dropped = false;
      if (updatedStop.subtotalPiasters === 0) {
        dropped = true;
        await tx
          .update(orderStops)
          .set({
            status: STOP_STATUSES.REJECTED,
            customerResolutionPending: false,
            cancelReason: "Every item was unavailable after acceptance",
            cancelReasonCode: STOP_CANCEL_REASONS.STORE_SHORT,
            updatedAt: now,
          })
          .where(eq(orderStops.id, stopId));
        await revokePendingStopPickupOtps(tx, [stopId], { now });
      }

      const sync = await syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        note: dropped
          ? `Store ${storeName} came up short on every item`
          : `Store ${storeName} reported a shortage`,
        cancelReason: "No store could supply the order",
        now,
      });

      return { sync, unavailability, storeName, dropped };
    });

    await announceItemOutcomes({
      order: outcome.sync.order,
      storeName: outcome.storeName,
      stopId,
      outcome: outcome.unavailability,
    });

    if (outcome.dropped) {
      if (outcome.sync.newStatus === PARENT_ORDER_STATUSES.CANCELLED) {
        await emitAndPushToUser(
          outcome.sync.order.customerId,
          "order:cancelled",
          { parentOrderId: outcome.sync.order.id, status: outcome.sync.newStatus },
          {
            title: "Otlob In - تم إلغاء الطلب",
            body: `لم يتمكن أي محل من توفير طلبك ${outcome.sync.order.orderNumber}؛ تم إلغاء الطلب.`,
          },
        );
      } else {
        await notifyCustomerStoreRemoved({
          customerId: outcome.sync.order.customerId,
          parentOrderId: outcome.sync.order.id,
          orderNumber: outcome.sync.order.orderNumber,
          storeName: outcome.storeName,
          totalCustomerDuePiasters: outcome.sync.order.totalCustomerDuePiasters,
        });
      }
      if (outcome.sync.order.driverId) {
        await emitAndPushToUser(outcome.sync.order.driverId, "order:updated", {
          parentOrderId: outcome.sync.order.id,
          stopId,
          status: outcome.sync.newStatus,
        });
      }
    }

    if (outcome.sync.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
      await notifyOrderAvailableForDispatch(outcome.sync.order);
    }

    res.json({ order: stripOrderCommission(outcome.sync.order) });
  },
);

/**
 * The store refuses the stop. The stop is paid nothing and earns no commission, and the platform
 * looks for another store of the same category that carries the same items at no higher a price.
 * When one is found the stop moves there; when none is, the part comes off the order and the rest
 * carries on. The customer is told either way and is never asked.
 */
storeStopsRouter.post(
  "/stops/:stopId/reject",
  validate({ params: stopIdParam, body: reasonBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { reason } = req.body as z.infer<typeof reasonBody>;

    const rejection = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.AWAITING_STORE) {
        throw badRequest("Stop cannot be rejected in its current state", "INVALID_STOP_STATE");
      }

      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId))
        .for("update");
      if (!order) throw notFound("Order not found");

      const settings = await getPlatformSettingsRow(tx);
      await tx
        .update(stores)
        .set({ rejectedCount: sql`${stores.rejectedCount} + 1` })
        .where(eq(stores.id, storeId));

      return rejectStopWithReplacement(tx, {
        order,
        stop,
        replacementAttempts: settings.storeReplacementAttempts,
        fallbackCommissionBps: settings.fallbackCommissionBps,
        storeSlaMinutes: settings.storeSlaMinutes,
        reason: reason ?? "Store rejected the order",
        reasonCode: STOP_CANCEL_REASONS.STORE_REJECTED,
        now: new Date(),
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
      });
    });

    await announceStopRejection(rejection);
    res.json({
      order: stripOrderCommission(rejection.order),
      replaced: rejection.replacement !== null,
    });
  },
);

storeStopsRouter.post(
  "/stops/:stopId/emergency-cancel",
  validate({ params: stopIdParam, body: reasonBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { reason } = req.body as z.infer<typeof reasonBody>;

    const outcome = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.ACCEPTED && stop.status !== STOP_STATUSES.DRIVER_ARRIVED) {
        throw badRequest("Emergency cancel is only allowed before pickup", "INVALID_STOP_STATE");
      }

      await tx
        .update(stores)
        .set({ emergencyCancelCount: sql`${stores.emergencyCancelCount} + 1` })
        .where(eq(stores.id, storeId));

      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.EMERGENCY_CANCELLED,
          customerResolutionPending: false,
          subtotalPiasters: 0,
          commissionPiasters: 0,
          driverPayStorePiasters: 0,
          cancelReason: reason ?? "Emergency store cancellation",
          updatedAt: new Date(),
        })
        .where(eq(orderStops.id, stopId));

      return syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        note: reason ?? "Emergency cancel",
      });
    });

    await emitAndPushToUser(
      outcome.order.customerId,
      "order:updated",
      { parentOrderId: outcome.order.id, status: outcome.newStatus },
      {
        title: "Otlob In - تحديث على طلبك",
        body: `حدث إلغاء طارئ في أحد المحلات؛ تم تحديث الفاتورة إلى ${outcome.order.totalCustomerDuePiasters / 100} ج.`,
      },
    );

    if (outcome.order.driverId) {
      await emitAndPushToUser(outcome.order.driverId, "order:updated", {
        parentOrderId: outcome.order.id,
        stopId,
        status: outcome.newStatus,
      });
    }

    res.json({ order: stripOrderCommission(outcome.order) });
  },
);

storeStopsRouter.post(
  "/stops/:stopId/verify-pickup",
  stopOtpVerifyLimiter,
  validate({ params: stopIdParam, body: otpBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { code } = req.body as z.infer<typeof otpBody>;

    const result = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.DRIVER_ARRIVED) {
        throw badRequest("Driver has not arrived at this store yet", "DRIVER_NOT_ARRIVED");
      }

      const now = new Date();
      const otp = await verifyStopOtpRecord(tx, stopId, OTP_TYPES.PICKUP, code, now);

      // An item whose fate was still open cannot be paid for. At handover it becomes a refund, so the
      // payout below is computed on what the store actually supplied.
      await forceRefundPendingItemsForStop(tx, stopId, now);
      const [payoutStop] = await tx
        .select({ driverPayStorePiasters: orderStops.driverPayStorePiasters })
        .from(orderStops)
        .where(eq(orderStops.id, stopId));

      await tx
        .update(orderStops)
        .set({ status: STOP_STATUSES.PICKED_UP, pickedUpAt: now, updatedAt: now })
        .where(eq(orderStops.id, stopId));

      await tx.insert(financialLedger).values({
        parentOrderId: stop.parentOrderId,
        orderStopId: stop.id,
        storeId: stop.storeId,
        driverId: otp.driverId,
        accountScope: "store",
        entryType: LEDGER_ENTRY_TYPES.STORE_PAYOUT_CASH,
        amountPiasters: payoutStop?.driverPayStorePiasters ?? stop.driverPayStorePiasters,
        note: `Driver paid store on pickup for stop ${stop.stopCode}`,
      });

      const [parent] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId))
        .for("update");

      const allStops = await tx
        .select()
        .from(orderStops)
        .where(eq(orderStops.parentOrderId, stop.parentOrderId));

      const activeStops = allStops.filter((s) => !isStopDropped(s.status));
      const allPickedUp = activeStops.every((s) => s.status === STOP_STATUSES.PICKED_UP);
      const nextParentStatus = allPickedUp
        ? PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY
        : PARENT_ORDER_STATUSES.IN_PICKUP;

      const [updatedParent] = await tx
        .update(parentOrders)
        .set({
          status: nextParentStatus,
          selfCancelLockedAt: parent.selfCancelLockedAt ?? now,
          updatedAt: now,
        })
        .where(eq(parentOrders.id, parent.id))
        .returning();

      await tx.insert(orderStatusHistory).values({
        parentOrderId: parent.id,
        orderStopId: stopId,
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        fromStatus: parent.status,
        toStatus: nextParentStatus,
        note: allPickedUp ? "All stops picked up; out for delivery" : "Stop picked up",
      });

      return { parent: updatedParent, allPickedUp };
    });

    if (result.allPickedUp) {
      await emitAndPushToUser(
        result.parent.customerId,
        "order:out_for_delivery",
        { parentOrderId: result.parent.id, orderNumber: result.parent.orderNumber },
        { title: "Otlob In", body: `الدليفري في طريقه إليك بالطلب ${result.parent.orderNumber}` },
      );
    }

    if (result.parent.driverId) {
      await emitAndPushToUser(result.parent.driverId, "order:stop_picked_up", {
        parentOrderId: result.parent.id,
        stopId,
        allPickedUp: result.allPickedUp,
      });
    }

    res.json({ order: stripOrderCommission(result.parent), allPickedUp: result.allPickedUp });
  },
);

storeStopsRouter.post(
  "/stops/:stopId/verify-return",
  stopOtpVerifyLimiter,
  validate({ params: stopIdParam, body: otpBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { code } = req.body as z.infer<typeof otpBody>;

    const result = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.RETURNING) {
        throw badRequest("Stop is not in returning state", "INVALID_STOP_STATE");
      }

      const now = new Date();
      const otp = await verifyStopOtpRecord(tx, stopId, OTP_TYPES.RETURN, code, now);

      await tx
        .update(orderStops)
        .set({ status: STOP_STATUSES.RETURNED, returnedAt: now, updatedAt: now })
        .where(eq(orderStops.id, stopId));

      await tx.insert(financialLedger).values({
        parentOrderId: stop.parentOrderId,
        orderStopId: stop.id,
        storeId: stop.storeId,
        driverId: otp.driverId,
        accountScope: "store",
        entryType: LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED,
        amountPiasters: -stop.driverPayStorePiasters,
        note: `Store refunded cash to driver upon return OTP for stop ${stop.stopCode}`,
      });

      // Goods that come back after the order was delivered take the platform's commission with
      // them: the accrual is reversed for this stop, so the shipping company owes nothing on goods
      // the customer never kept. A return before delivery has no accrual yet, so nothing is written.
      const [deliveredParent] = await tx
        .select({ status: parentOrders.status, driverId: parentOrders.driverId })
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId));

      if (
        deliveredParent?.status === PARENT_ORDER_STATUSES.DELIVERED &&
        stop.commissionPiasters > 0
      ) {
        const [returnedDriver] = deliveredParent.driverId
          ? await tx
              .select({ shippingCompanyId: users.shippingCompanyId })
              .from(users)
              .where(eq(users.id, deliveredParent.driverId))
          : [];
        await tx.insert(financialLedger).values({
          parentOrderId: stop.parentOrderId,
          orderStopId: stop.id,
          storeId: stop.storeId,
          driverId: deliveredParent.driverId ?? otp.driverId,
          shippingCompanyId: returnedDriver?.shippingCompanyId ?? null,
          accountScope: "platform",
          entryType: LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
          amountPiasters: -stop.commissionPiasters,
          note: `Platform commission reversed for returned stop ${stop.stopCode}`,
        });
      }

      await tx.insert(orderStatusHistory).values({
        parentOrderId: stop.parentOrderId,
        orderStopId: stop.id,
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        fromStatus: STOP_STATUSES.RETURNING,
        toStatus: STOP_STATUSES.RETURNED,
        note: "Store verified return OTP and refunded cash to driver",
      });

      const remainingReturning = await tx
        .select()
        .from(orderStops)
        .where(
          and(
            eq(orderStops.parentOrderId, stop.parentOrderId),
            eq(orderStops.status, STOP_STATUSES.RETURNING),
          ),
        );

      let updatedParent = null;
      if (remainingReturning.length === 0) {
        const [p] = await tx
          .update(parentOrders)
          .set({ status: PARENT_ORDER_STATUSES.RETURNED, updatedAt: now })
          .where(eq(parentOrders.id, stop.parentOrderId))
          .returning();
        updatedParent = p;

        await tx.insert(orderStatusHistory).values({
          parentOrderId: stop.parentOrderId,
          actorUserId: req.user!.id,
          actorRole: req.user!.role,
          fromStatus: PARENT_ORDER_STATUSES.RETURNING,
          toStatus: PARENT_ORDER_STATUSES.RETURNED,
          note: "All returning stops verified and returned",
        });
      }

      return { stopId, updatedParent };
    });

    res.json({
      stopId: result.stopId,
      updatedParent: result.updatedParent ? stripOrderCommission(result.updatedParent) : null,
    });
  },
);

storeStopsRouter.get(
  "/returns",
  validate({ query: storeReturnsQuerySchema }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const filters = req.validatedQuery as z.infer<typeof storeReturnsQuerySchema>;
    const returns = await listReturnedStops(db, { ...filters, storeId });
    res.json({ returns });
  },
);

storeStopsRouter.get("/stats", async (req, res) => {
  const storeId = getStoreId(req);
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId));
  if (!store) throw notFound("Store not found");

  const [totals] = await db
    .select({
      completedStops: sql<number>`count(*) filter (where ${orderStops.status} = 'picked_up' and ${parentOrders.status} = 'delivered')::int`,
      grossSalesPiasters: sql<number>`coalesce(sum(${orderStops.subtotalPiasters}) filter (where ${parentOrders.status} = 'delivered'), 0)::int`,
      returnedStops: sql<number>`count(*) filter (where ${orderStops.status} = 'returned')::int`,
    })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .where(and(eq(orderStops.storeId, storeId), ne(orderStops.status, STOP_STATUSES.CUSTOMER_CANCELLED)));

  res.json({
    stats: {
      ...totals,
      rejectedCount: store.rejectedCount,
      timeoutCount: store.timeoutCount,
      emergencyCancelCount: store.emergencyCancelCount,
      ratingAvg: store.ratingAvg,
      ratingCount: store.ratingCount,
    },
  });
});
