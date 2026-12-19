import { and, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import {
  AUTO_RESOLUTION_MODES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
} from "../config/constants.ts";
import { db } from "../db/index.ts";
import {
  orderStatusHistory,
  orderStops,
  parentOrders,
  stores,
} from "../db/schema/index.ts";
import {
  emitAndPushToAdmins,
  emitAndPushToStore,
  emitAndPushToUser,
  logger,
  notifyCustomerActionRequired,
  notifyOrderAvailableForDispatch,
} from "../services/notification.service.ts";
import { syncParentOrderTotalsAndState } from "../services/order-lifecycle.service.ts";
import { processDriverPickupNudges } from "./driver-pickup-nudge.job.ts";

async function claimPendingStoreReminders(stage: "1m" | "3m", cutoff: Date, now: Date) {
  const reminderCol =
    stage === "1m" ? orderStops.reminder1mSentAt : orderStops.reminder3mSentAt;
  const updateSet =
    stage === "1m"
      ? { reminder1mSentAt: now, updatedAt: now }
      : { reminder3mSentAt: now, updatedAt: now };

  return db.transaction(async (tx) => {
    const locked = await tx
      .select()
      .from(orderStops)
      .where(
        and(
          eq(orderStops.status, STOP_STATUSES.AWAITING_STORE),
          isNull(reminderCol),
          lte(orderStops.createdAt, cutoff),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);

    if (locked.length > 0) {
      await tx
        .update(orderStops)
        .set(updateSet)
        .where(inArray(orderStops.id, locked.map((s) => s.id)));
    }
    return locked;
  });
}

/**
 * PostgreSQL-backed SLA Poller using FOR UPDATE SKIP LOCKED.
 * Operates independently on order_stops (1m reminder, 3m reminder+admin alert, 5m timeout),
 * on parent_orders customer 5-minute decision window (smart Auto-Proceed vs Auto-Cancel), and on
 * the driver who has been given an order but collected nothing yet (company nudge only).
 */
export async function processPendingSlaEscalations(now: Date = new Date()): Promise<{
  reminders1m: number;
  reminders3m: number;
  timedOutStops: number;
  resolvedCustomerOrders: number;
  driverPickupNudges: number;
}> {
  let reminders1m = 0;
  let reminders3m = 0;
  let timedOutStops = 0;
  let resolvedCustomerOrders = 0;

  // 1. 1-minute store reminder
  const oneMinAgo = new Date(now.getTime() - 60 * 1000);
  const due1m = await claimPendingStoreReminders("1m", oneMinAgo, now);

  for (const stop of due1m) {
    reminders1m += 1;
    await emitAndPushToStore(
      stop.storeId,
      "store:sla_reminder_1m",
      { stopId: stop.id, stopCode: stop.stopCode },
      {
        title: "Otlob In - تذكير طلب معلق",
        body: `الطلب ${stop.stopCode} ينتظر تأكيدك منذ دقيقة`,
        highPrioritySound: true,
      },
    );
  }

  // 2. 3-minute store reminder + urgent Admin escalation
  const threeMinAgo = new Date(now.getTime() - 3 * 60 * 1000);
  const due3m = await claimPendingStoreReminders("3m", threeMinAgo, now);

  for (const stop of due3m) {
    reminders3m += 1;
    await emitAndPushToStore(
      stop.storeId,
      "store:sla_reminder_3m",
      { stopId: stop.id, stopCode: stop.stopCode },
      {
        title: "Otlob In - تنبيه عاجل",
        body: `مرت 3 دقائق على الطلب ${stop.stopCode} دون رد!`,
        highPrioritySound: true,
      },
    );
    await emitAndPushToAdmins(
      "admin:store_sla_3m",
      { stopId: stop.id, storeId: stop.storeId, stopCode: stop.stopCode },
      {
        title: "Otlob In Admin - تأخر محل",
        body: `المحل رقم ${stop.storeId} لم يرد على الطلب ${stop.stopCode} منذ 3 دقائق`,
      },
    );
  }

  // 3. 5-minute store timeout (runs independently even if parentOrder is already in awaiting_customer_action)
  const expiredStopIds = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: orderStops.id })
      .from(orderStops)
      .where(
        and(
          eq(orderStops.status, STOP_STATUSES.AWAITING_STORE),
          lte(orderStops.slaDeadlineAt, now),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);
    return locked.map((r) => r.id);
  });

  for (const stopId of expiredStopIds) {
    const outcome = await db.transaction(async (tx) => {
      const [stop] = await tx
        .select()
        .from(orderStops)
        .where(and(eq(orderStops.id, stopId), eq(orderStops.status, STOP_STATUSES.AWAITING_STORE)))
        .for("update");
      if (!stop) {
        return null;
      }

      await tx
        .update(stores)
        .set({ timeoutCount: sql`${stores.timeoutCount} + 1` })
        .where(eq(stores.id, stop.storeId));

      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.TIMED_OUT,
          customerResolutionPending: true,
          subtotalPiasters: 0,
          commissionPiasters: 0,
          driverPayStorePiasters: 0,
          respondedAt: now,
          cancelReason: "Store did not respond within 5 minutes",
          updatedAt: now,
        })
        .where(eq(orderStops.id, stop.id));

      return syncParentOrderTotalsAndState(tx, stop.parentOrderId, {
        actorRole: "system",
        extendCustomerWindow: true,
        note: `Stop ${stop.stopCode} timed out after 5 minutes`,
        now,
      });
    });

    if (outcome) {
      timedOutStops += 1;
      await notifyCustomerActionRequired({
        customerId: outcome.order.customerId,
        previousStatus: outcome.previousStatus,
        parentOrderId: outcome.order.id,
        stopId,
        reason: "timed_out",
        autoResolutionMode: outcome.order.autoResolutionMode,
        expiresAt: outcome.order.customerDecisionExpiresAt,
        title: "Otlob In - لم يرد المحل",
        body:
          outcome.order.autoResolutionMode === AUTO_RESOLUTION_MODES.AUTO_PROCEED
            ? "لديك 5 دقائق لتعديل المحل أو الإلغاء، وإلا سيتم اعتماد الطلب تلقائياً بالمتاح."
            : "لديك 5 دقائق لتأكيد الاستكمال أو اختيار محل بديل، وإلا سيتم إلغاء الطلب تلقائياً حفاظاً عليك.",
      });
    }
  }

  // 4. Customer 5-minute decision expiration (Smart Auto-Proceed vs Auto-Cancel)
  const expiredCustomerOrderIds = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: parentOrders.id })
      .from(parentOrders)
      .where(
        and(
          eq(parentOrders.status, PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION),
          isNotNull(parentOrders.customerDecisionExpiresAt),
          lte(parentOrders.customerDecisionExpiresAt, now),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);
    return locked.map((r) => r.id);
  });

  for (const orderId of expiredCustomerOrderIds) {
    const outcome = await db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(
          and(
            eq(parentOrders.id, orderId),
            eq(parentOrders.status, PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION),
          ),
        )
        .for("update");
      if (!order) {
        return null;
      }

      const stops = await tx
        .select()
        .from(orderStops)
        .where(eq(orderStops.parentOrderId, order.id));

      if (order.autoResolutionMode === AUTO_RESOLUTION_MODES.AUTO_PROCEED) {
        // Clear pending customer flags and convert shortage stops to accepted
        for (const s of stops.filter((st) => st.customerResolutionPending)) {
          const nextStopStatus =
            s.status === STOP_STATUSES.AWAITING_CUSTOMER_ACTION
              ? STOP_STATUSES.ACCEPTED
              : s.status;
          await tx
            .update(orderStops)
            .set({ status: nextStopStatus, customerResolutionPending: false, updatedAt: now })
            .where(eq(orderStops.id, s.id));
        }

        return syncParentOrderTotalsAndState(tx, order.id, {
          actorRole: "system",
          note: "Customer 5-minute window expired; auto-proceeded with available items",
          now,
        });
      }

      // Safe Auto-Cancel
      await tx
        .update(orderStops)
        .set({ customerResolutionPending: false, updatedAt: now })
        .where(eq(orderStops.parentOrderId, order.id));

      const [cancelled] = await tx
        .update(parentOrders)
        .set({
          status: PARENT_ORDER_STATUSES.CANCELLED,
          customerDecisionExpiresAt: null,
          autoResolutionMode: null,
          cancelledAt: now,
          cancelReason: "Auto-cancelled after 5-minute customer window due to major order change",
          updatedAt: now,
        })
        .where(eq(parentOrders.id, order.id))
        .returning();

      await tx.insert(orderStatusHistory).values({
        parentOrderId: order.id,
        actorRole: "system",
        fromStatus: order.status,
        toStatus: PARENT_ORDER_STATUSES.CANCELLED,
        note: "Smart Auto-Cancel executed",
      });

      return { previousStatus: order.status, newStatus: PARENT_ORDER_STATUSES.CANCELLED, order: cancelled };
    });

    if (outcome) {
      resolvedCustomerOrders += 1;
      if (outcome.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
        await notifyOrderAvailableForDispatch(outcome.order);
        await emitAndPushToUser(
          outcome.order.customerId,
          "order:auto_proceeded",
          { parentOrderId: outcome.order.id, status: outcome.newStatus },
          {
            title: "Otlob In - تم اعتماد الطلب",
            body: `تم اعتماد طلبك ${outcome.order.orderNumber} بالمتاح وجاري تجهيزه.`,
          },
        );
      } else if (outcome.newStatus === PARENT_ORDER_STATUSES.CANCELLED) {
        await emitAndPushToUser(
          outcome.order.customerId,
          "order:auto_cancelled",
          { parentOrderId: outcome.order.id, status: outcome.newStatus },
          {
            title: "Otlob In - تم إلغاء الطلب حفاظاً عليك",
            body: `تم إلغاء الطلب ${outcome.order.orderNumber} تلقائياً بعد تغير قيمة الطلب وعدم الرد خلال 5 دقائق.`,
          },
        );
      }
    }
  }

  // 5. Driver assigned but nothing collected: the company is nudged, and only the company.
  const driverPickupNudges = await processDriverPickupNudges(now);

  return { reminders1m, reminders3m, timedOutStops, resolvedCustomerOrders, driverPickupNudges };
}

let intervalHandle: NodeJS.Timeout | null = null;

export function startSlaEscalationPoller(intervalMs = 15_000): void {
  if (intervalHandle) {
    return;
  }
  intervalHandle = setInterval(() => {
    processPendingSlaEscalations().catch((err) => {
      logger.error({ err }, "SLA escalation poller iteration failed");
    });
  }, intervalMs);
}

export function stopSlaEscalationPoller(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
