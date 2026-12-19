import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import { stores } from "../db/schema/index.ts";
import { emitAndPushToAdmins, logger } from "../services/notification.service.ts";
import {
  computeStoreReliability,
  STORE_RELIABILITY_MIN_LOST_STOPS,
  STORE_RELIABILITY_MIN_RATIO_PERCENT,
  STORE_RELIABILITY_NOTIFY_COOLDOWN_DAYS,
} from "../services/store-reliability.service.ts";

export const STORE_RELIABILITY_WINDOW_DAYS = 7;

export interface StoreReliabilityAlert {
  storeId: number;
  storeName: string;
  receivedStops: number;
  lostStops: number;
  shortStops: number;
  lostRatioPercent: number;
}

/**
 * The weekly reliability pass. It reads the last seven days of stops for every store, keeps the ones
 * that are both losing enough stops and losing them often enough, and tells the admin about each of
 * them once. A store that is already in the cooldown is left alone, so a shop cannot raise the same
 * alarm every day, and the stamp is what remembers it: no counter, nothing to drift.
 */
export async function processStoreReliability(
  now: Date = new Date(),
): Promise<{ flagged: number; notified: StoreReliabilityAlert[] }> {
  const rows = await computeStoreReliability({ days: STORE_RELIABILITY_WINDOW_DAYS, now });
  const flagged = rows.filter((row) => row.flagged);
  if (flagged.length === 0) {
    return { flagged: 0, notified: [] };
  }

  const cooldownStart = new Date(
    now.getTime() - STORE_RELIABILITY_NOTIFY_COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
  );

  const due = flagged.filter(
    (row) => row.lastNotifiedAt === null || row.lastNotifiedAt.getTime() < cooldownStart.getTime(),
  );
  if (due.length === 0) {
    return { flagged: flagged.length, notified: [] };
  }

  // Claim the stores in one statement so two passes cannot both decide to send.
  const claimed = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: stores.id })
      .from(stores)
      .where(
        and(
          inArray(
            stores.id,
            due.map((row) => row.storeId),
          ),
          or(isNull(stores.reliabilityNotifiedAt), lt(stores.reliabilityNotifiedAt, cooldownStart)),
        ),
      )
      .for("update", { skipLocked: true });

    if (locked.length > 0) {
      await tx
        .update(stores)
        .set({ reliabilityNotifiedAt: now, updatedAt: now })
        .where(
          inArray(
            stores.id,
            locked.map((row) => row.id),
          ),
        );
    }
    return locked.map((row) => row.id);
  });

  const notified: StoreReliabilityAlert[] = [];
  for (const row of due) {
    if (!claimed.includes(row.storeId)) {
      continue;
    }
    await emitAndPushToAdmins(
      "admin:store_reliability",
      {
        storeId: row.storeId,
        storeName: row.storeName,
        receivedStops: row.receivedStops,
        lostStops: row.lostStops,
        shortStops: row.shortStops,
        lostRatioPercent: row.lostRatioPercent,
        windowDays: STORE_RELIABILITY_WINDOW_DAYS,
        minLostStops: STORE_RELIABILITY_MIN_LOST_STOPS,
        minRatioPercent: STORE_RELIABILITY_MIN_RATIO_PERCENT,
      },
      {
        title: "Otlob In Admin - محل غير مستقر",
        body: `المحل ${row.storeName} رفض أو ترك ${row.lostStops} من ${row.receivedStops} طلب (${row.lostRatioPercent}%) خلال ${STORE_RELIABILITY_WINDOW_DAYS} أيام`,
      },
    );
    notified.push({
      storeId: row.storeId,
      storeName: row.storeName,
      receivedStops: row.receivedStops,
      lostStops: row.lostStops,
      shortStops: row.shortStops,
      lostRatioPercent: row.lostRatioPercent,
    });
  }

  return { flagged: flagged.length, notified };
}

let intervalHandle: NodeJS.Timeout | null = null;

/**
 * Hourly tick, daily work: the aggregate is one grouped query over a week of stops, and the seven-day
 * stamp is what makes it weekly. Nothing here keeps its own clock, so a restart cannot lose a day or
 * fire the same store twice.
 */
export function startStoreReliabilityJob(intervalMs = 60 * 60 * 1000): void {
  if (intervalHandle) {
    return;
  }
  intervalHandle = setInterval(() => {
    processStoreReliability().catch((err) => {
      logger.error({ err }, "Store reliability pass failed");
    });
  }, intervalMs);
}

export function stopStoreReliabilityJob(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
