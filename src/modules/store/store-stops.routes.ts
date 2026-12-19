import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  LEDGER_ENTRY_TYPES,
  OTP_TYPES,
  PARENT_ORDER_STATUSES,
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
  products,
  stores,
  users,
} from "../../db/schema/index.ts";
import { stopOtpVerifyLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  emitAndPushToUser,
  notifyCustomerActionRequired,
  notifyOrderAvailableForDispatch,
} from "../../services/notification.service.ts";
import {
  isStopDropped,
  listReturnedStops,
  syncParentOrderTotalsAndState,
  verifyStopOtpRecord,
} from "../../services/order-lifecycle.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import {
  getStoreId,
  otpBody,
  reasonBody,
  shortageBody,
  stopIdParam,
  storeReturnsQuerySchema,
} from "./store.schema.ts";

export const storeStopsRouter = Router();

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
        ...s.stop,
        orderNumber: s.parentOrder.orderNumber,
        parentStatus: s.parentOrder.status,
        items: items.filter((i) => i.orderStopId === s.stop.id),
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

storeStopsRouter.post("/stops/:stopId/accept", validate({ params: stopIdParam }), async (req, res) => {
  const storeId = getStoreId(req);
  const stopId = Number(req.params.stopId);

  const outcome = await db.transaction(async (tx) => {
    const stop = await lockOwnedStoreStop(tx, stopId, storeId);
    if (stop.status !== STOP_STATUSES.AWAITING_STORE) {
      throw badRequest("Stop is not awaiting store confirmation", "INVALID_STOP_STATE");
    }

    await tx
      .update(orderStops)
      .set({ status: STOP_STATUSES.ACCEPTED, respondedAt: new Date(), updatedAt: new Date() })
      .where(eq(orderStops.id, stopId));

    await tx.insert(orderStatusHistory).values({
      parentOrderId: stop.parentOrderId,
      orderStopId: stopId,
      actorUserId: req.user!.id,
      actorRole: req.user!.role,
      fromStatus: stop.status,
      toStatus: STOP_STATUSES.ACCEPTED,
    });

    return syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
      actorUserId: req.user!.id,
      actorRole: req.user!.role,
    });
  });

  if (outcome.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
    await notifyOrderAvailableForDispatch(outcome.order);
    await emitAndPushToUser(
      outcome.order.customerId,
      "order:status_changed",
      { parentOrderId: outcome.order.id, status: outcome.newStatus },
      { title: "Otlob In", body: `تم تأكيد طلبك ${outcome.order.orderNumber} وجاري تجهيزه` },
    );
  }

  res.json({ order: outcome.order });
});

storeStopsRouter.post(
  "/stops/:stopId/report-shortage",
  validate({ params: stopIdParam, body: shortageBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { unavailableOrderItemIds } = req.body as z.infer<typeof shortageBody>;

    const outcome = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.AWAITING_STORE) {
        throw badRequest("Stop cannot be modified in its current state", "INVALID_STOP_STATE");
      }

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderStopId, stopId));
      const targetItems = items.filter((i) => unavailableOrderItemIds.includes(i.id));
      if (targetItems.length === 0) {
        throw badRequest("No matching items found in this stop", "ITEMS_NOT_FOUND");
      }

      await tx
        .update(orderItems)
        .set({ isRemovedByStore: true })
        .where(and(eq(orderItems.orderStopId, stopId), inArray(orderItems.id, unavailableOrderItemIds)));

      const unavailableProductIds = targetItems
        .map((i) => i.productId)
        .filter((id): id is number => id !== null);
      if (unavailableProductIds.length > 0) {
        await tx
          .update(products)
          .set({ isAvailable: false, updatedAt: new Date() })
          .where(and(eq(products.storeId, storeId), inArray(products.id, unavailableProductIds)));
      }

      const remainingItems = items.filter(
        (i) => !unavailableOrderItemIds.includes(i.id) && !i.isRemovedByStore,
      );
      const newSubtotal = remainingItems.reduce((sum, i) => sum + i.totalPricePiasters, 0);
      const newCommission = remainingItems.reduce((sum, i) => sum + i.commissionPiasters, 0);

      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.AWAITING_CUSTOMER_ACTION,
          customerResolutionPending: true,
          subtotalPiasters: newSubtotal,
          commissionPiasters: newCommission,
          driverPayStorePiasters: newSubtotal - newCommission,
          respondedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(orderStops.id, stopId));

      return syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        extendCustomerWindow: true,
        note: "Store reported shortage",
      });
    });

    await notifyCustomerActionRequired({
      customerId: outcome.order.customerId,
      previousStatus: outcome.previousStatus,
      parentOrderId: outcome.order.id,
      stopId,
      reason: "shortage",
      autoResolutionMode: outcome.order.autoResolutionMode,
      expiresAt: outcome.order.customerDecisionExpiresAt,
      title: "Otlob In - إجراء مطلوب",
      body: "أحد الأصناف غير متوفر؛ لديك 5 دقائق لاختيار استكمال أو تغيير المحل أو الإلغاء.",
    });

    res.json({ order: outcome.order });
  },
);

storeStopsRouter.post(
  "/stops/:stopId/reject",
  validate({ params: stopIdParam, body: reasonBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const stopId = Number(req.params.stopId);
    const { reason } = req.body as z.infer<typeof reasonBody>;

    const outcome = await db.transaction(async (tx) => {
      const stop = await lockOwnedStoreStop(tx, stopId, storeId);
      if (stop.status !== STOP_STATUSES.AWAITING_STORE) {
        throw badRequest("Stop cannot be rejected in its current state", "INVALID_STOP_STATE");
      }

      await tx
        .update(stores)
        .set({ rejectedCount: sql`${stores.rejectedCount} + 1` })
        .where(eq(stores.id, storeId));

      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.REJECTED,
          customerResolutionPending: true,
          subtotalPiasters: 0,
          commissionPiasters: 0,
          driverPayStorePiasters: 0,
          cancelReason: reason ?? "Store rejected order",
          respondedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(orderStops.id, stopId));

      return syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorUserId: req.user!.id,
        actorRole: req.user!.role,
        extendCustomerWindow: true,
        note: reason ?? "Store rejected stop",
      });
    });

    await notifyCustomerActionRequired({
      customerId: outcome.order.customerId,
      previousStatus: outcome.previousStatus,
      parentOrderId: outcome.order.id,
      stopId,
      reason: "rejected",
      autoResolutionMode: outcome.order.autoResolutionMode,
      expiresAt: outcome.order.customerDecisionExpiresAt,
      title: "Otlob In - اعتذر المحل عن الطلب",
      body: "لديك 5 دقائق لاستبدال المحل أو الاستكمال أو الإلغاء.",
    });

    res.json({ order: outcome.order });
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

    res.json({ order: outcome.order });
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
        amountPiasters: stop.driverPayStorePiasters,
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

    res.json({ order: result.parent, allPickedUp: result.allPickedUp });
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

    res.json(result);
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
      totalCommissionPiasters: sql<number>`coalesce(sum(${orderStops.commissionPiasters}) filter (where ${parentOrders.status} = 'delivered'), 0)::int`,
      netCashReceivedPiasters: sql<number>`coalesce(sum(${orderStops.driverPayStorePiasters}) filter (where ${parentOrders.status} = 'delivered'), 0)::int`,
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
