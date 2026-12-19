import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { STOP_CANCEL_REASONS, STOP_STATUSES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { orderStops, parentOrders, stores } from "../db/schema/index.ts";
import { rejectStopWithReplacement } from "../modules/orders/replacement.service.ts";
import { getPlatformSettingsRow } from "../services/cart-pricing.service.ts";
import {
  announceStopRejection,
  emitAndPushToStore,
  logger,
  notifyCustomerItemDecisionResolved,
} from "../services/notification.service.ts";
import { expirePendingItemDecisions } from "../services/substitution.service.ts";
import { processDriverPickupNudges } from "./driver-pickup-nudge.job.ts";

/**
 * The one-minute reminder. It exists for a store that has not opened the stop yet, so a stop that
 * has been opened is never claimed and never stamped: the reminder does not apply to it.
 */
async function claimOneMinuteReminders(cutoff: Date, now: Date) {
  return db.transaction(async (tx) => {
    const locked = await tx
      .select()
      .from(orderStops)
      .where(
        and(
          eq(orderStops.status, STOP_STATUSES.AWAITING_STORE),
          isNull(orderStops.reminder1mSentAt),
          isNull(orderStops.storeViewedAt),
          lte(orderStops.createdAt, cutoff),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);

    if (locked.length > 0) {
      await tx
        .update(orderStops)
        .set({ reminder1mSentAt: now, updatedAt: now })
        .where(
          inArray(
            orderStops.id,
            locked.map((stop) => stop.id),
          ),
        );
    }
    return locked;
  });
}

/** The warning before the deadline, once, whether or not the store has opened the stop. */
async function claimThreeMinuteWarnings(cutoff: Date, now: Date) {
  return db.transaction(async (tx) => {
    const locked = await tx
      .select()
      .from(orderStops)
      .where(
        and(
          eq(orderStops.status, STOP_STATUSES.AWAITING_STORE),
          isNull(orderStops.reminder3mSentAt),
          lte(orderStops.createdAt, cutoff),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);

    if (locked.length > 0) {
      await tx
        .update(orderStops)
        .set({ reminder3mSentAt: now, updatedAt: now })
        .where(
          inArray(
            orderStops.id,
            locked.map((stop) => stop.id),
          ),
        );
    }
    return locked;
  });
}

/**
 * PostgreSQL-backed SLA poller using FOR UPDATE SKIP LOCKED. Three things it owns:
 *
 * 1. The one-minute nudge to a store that has not opened the stop yet.
 * 2. The warning before the deadline, and the deadline itself: a stop that gets no answer in time
 *    counts as rejected, exactly like a refusal, so it goes through the same replacement search and
 *    the customer is told rather than asked.
 * 3. The ten-minute window on one item a store could not supply: no answer means the item refunds
 *    itself and the order carries on.
 */
export async function processPendingSlaEscalations(now: Date = new Date()): Promise<{
  reminders1m: number;
  deadlineWarnings: number;
  rejectedStops: number;
  expiredItemDecisions: number;
  driverPickupNudges: number;
}> {
  let reminders1m = 0;
  let reminders3m = 0;
  let rejectedStops = 0;

  const settings = await getPlatformSettingsRow();

  // 1. One-minute reminder, only while the store has not opened the stop.
  const oneMinAgo = new Date(now.getTime() - 60 * 1000);
  const due1m = await claimOneMinuteReminders(oneMinAgo, now);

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

  // 2. The warning before the deadline. With a five-minute window it lands at three minutes; a
  // shorter window warns a minute before its end instead of at the deadline itself.
  const warnAtMinutes = Math.min(3, Math.max(1, settings.storeSlaMinutes - 1));
  const warnCutoff = new Date(now.getTime() - warnAtMinutes * 60 * 1000);
  const dueWarn = await claimThreeMinuteWarnings(warnCutoff, now);

  for (const stop of dueWarn) {
    reminders3m += 1;
    const minutesLeft = Math.max(
      1,
      Math.round((stop.slaDeadlineAt.getTime() - now.getTime()) / 60000),
    );
    await emitAndPushToStore(
      stop.storeId,
      "store:sla_deadline_warning",
      {
        stopId: stop.id,
        stopCode: stop.stopCode,
        minutesLeft,
        slaDeadlineAt: stop.slaDeadlineAt,
      },
      {
        title: "Otlob In - مهلة الرد تقترب",
        body: `باقي ${minutesLeft} دقيقة على انتهاء مهلة الطلب ${stop.stopCode}، وبعدها يُعتبر الطلب مرفوضاً.`,
        highPrioritySound: true,
      },
    );
  }

  // 2. Store window expired: no answer is a rejection.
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
    return locked.map((row) => row.id);
  });

  for (const stopId of expiredStopIds) {
    const rejection = await db.transaction(async (tx) => {
      const [stop] = await tx
        .select()
        .from(orderStops)
        .where(and(eq(orderStops.id, stopId), eq(orderStops.status, STOP_STATUSES.AWAITING_STORE)))
        .for("update");
      if (!stop) {
        return null;
      }

      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, stop.parentOrderId))
        .for("update");
      if (!order) {
        return null;
      }

      const settings = await getPlatformSettingsRow(tx);
      await tx
        .update(stores)
        .set({ timeoutCount: sql`${stores.timeoutCount} + 1` })
        .where(eq(stores.id, stop.storeId));

      return rejectStopWithReplacement(tx, {
        order,
        stop,
        replacementAttempts: settings.storeReplacementAttempts,
        fallbackCommissionBps: settings.fallbackCommissionBps,
        storeSlaMinutes: settings.storeSlaMinutes,
        reason: `No answer within ${settings.storeSlaMinutes} minutes`,
        reasonCode: STOP_CANCEL_REASONS.STORE_REJECTED,
        now,
        actorRole: "system",
      });
    });

    if (rejection) {
      rejectedStops += 1;
      await announceStopRejection(rejection);
    }
  }

  // 3. Item decisions whose ten minutes ran out: refund the line and let the order continue.
  const expiredItems = await expirePendingItemDecisions(now);
  for (const item of expiredItems) {
    if (item.customerId === 0) {
      continue;
    }
    await notifyCustomerItemDecisionResolved({
      customerId: item.customerId,
      parentOrderId: item.parentOrderId,
      orderNumber: item.orderNumber,
      itemName: item.itemName,
      outcome: "refunded",
      chargedUnitPricePiasters: 0,
      quantity: 1,
    });
  }

  // 4. Driver assigned but nothing collected: the company is nudged, and only the company.
  const driverPickupNudges = await processDriverPickupNudges(now);

  return {
    reminders1m,
    deadlineWarnings: reminders3m,
    rejectedStops,
    expiredItemDecisions: expiredItems.length,
    driverPickupNudges,
  };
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
