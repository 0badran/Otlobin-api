import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { STOP_CANCEL_REASONS, STOP_STATUSES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { orderStops, parentOrders, storeCategories, stores } from "../db/schema/index.ts";

/** A store that loses this many stops in the window is worth a look, if the ratio agrees. */
export const STORE_RELIABILITY_MIN_LOST_STOPS = 3;
/** And only when it lost this share of what it was sent. A busy store can lose three and be fine. */
export const STORE_RELIABILITY_MIN_RATIO_PERCENT = 15;
/** One notification per store in this many days, however bad it looks in between. */
export const STORE_RELIABILITY_NOTIFY_COOLDOWN_DAYS = 7;

export interface StoreReliabilityRow {
  storeId: number;
  storeName: string;
  storePhone: string;
  categoryId: number;
  categoryNameAr: string;
  receivedStops: number;
  /** Refusals and missed windows together: the same fault from the customer's side. */
  lostStops: number;
  /** A separate number the admin can see: the store accepted and then came up short. */
  shortStops: number;
  lostRatioPercent: number;
  flagged: boolean;
  lastNotifiedAt: Date | null;
}

/**
 * How each store behaved over a window, worst first. The counts are read from the stops themselves:
 * every refusal, missed window and post-acceptance shortfall is already stamped there with its reason
 * code, so there is no second counter to drift away from the record.
 *
 * A lost stop is a stop with the store_rejected code, which covers both a refusal and a window that
 * ran out (silence is a rejection). A store_short stop is counted on its own line and deliberately
 * kept out of the ratio: the store did take the order and supplied most of it.
 */
export async function computeStoreReliability(options: { days: number; now?: Date }) {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - options.days * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({
      storeId: stores.id,
      storeName: stores.name,
      storePhone: stores.phone,
      categoryId: stores.categoryId,
      categoryNameAr: storeCategories.nameAr,
      lastNotifiedAt: stores.reliabilityNotifiedAt,
      receivedStops: sql<number>`count(${orderStops.id})::int`,
      lostStops: sql<number>`count(${orderStops.id}) filter (where ${orderStops.cancelReasonCode} = ${STOP_CANCEL_REASONS.STORE_REJECTED})::int`,
      shortStops: sql<number>`count(${orderStops.id}) filter (where ${orderStops.cancelReasonCode} = ${STOP_CANCEL_REASONS.STORE_SHORT})::int`,
    })
    .from(stores)
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .leftJoin(
      orderStops,
      and(eq(orderStops.storeId, stores.id), gte(orderStops.createdAt, since)),
    )
    .groupBy(
      stores.id,
      stores.name,
      stores.phone,
      stores.categoryId,
      storeCategories.nameAr,
      stores.reliabilityNotifiedAt,
    );

  const computed: StoreReliabilityRow[] = rows
    .filter((row) => row.receivedStops > 0)
    .map((row) => {
      const lostRatioPercent =
        row.receivedStops === 0 ? 0 : Math.round((row.lostStops / row.receivedStops) * 1000) / 10;
      return {
        storeId: row.storeId,
        storeName: row.storeName,
        storePhone: row.storePhone,
        categoryId: row.categoryId,
        categoryNameAr: row.categoryNameAr,
        receivedStops: row.receivedStops,
        lostStops: row.lostStops,
        shortStops: row.shortStops,
        lostRatioPercent,
        flagged:
          row.lostStops >= STORE_RELIABILITY_MIN_LOST_STOPS &&
          lostRatioPercent >= STORE_RELIABILITY_MIN_RATIO_PERCENT,
        lastNotifiedAt: row.lastNotifiedAt,
      };
    });

  computed.sort((a, b) => {
    if (b.lostRatioPercent !== a.lostRatioPercent) return b.lostRatioPercent - a.lostRatioPercent;
    if (b.lostStops !== a.lostStops) return b.lostStops - a.lostStops;
    return b.receivedStops - a.receivedStops;
  });

  return computed;
}

export interface StoreReliabilitySummary {
  days: number;
  minLostStops: number;
  minRatioPercent: number;
  stores: StoreReliabilityRow[];
}

/** The admin's view: the same numbers the daily pass uses, worst first, with nothing hidden. */
export async function listStoreReliability(options: {
  days: number;
  limit: number;
  now?: Date;
}): Promise<StoreReliabilitySummary> {
  const rows = await computeStoreReliability(options);
  return {
    days: options.days,
    minLostStops: STORE_RELIABILITY_MIN_LOST_STOPS,
    minRatioPercent: STORE_RELIABILITY_MIN_RATIO_PERCENT,
    stores: rows.slice(0, options.limit),
  };
}
