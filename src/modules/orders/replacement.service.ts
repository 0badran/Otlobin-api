import { and, eq, inArray, notInArray } from "drizzle-orm";
import { PARENT_ORDER_STATUSES, STOP_STATUSES } from "../../config/constants.ts";
import type { DbTransaction } from "../../db/index.ts";
import {
  orderItems,
  orderStops,
  parentOrders,
  products,
  productVariants,
  storeCategories,
  stores,
} from "../../db/schema/index.ts";
import { haversineDistanceMeters } from "../../services/geo.service.ts";
import { syncParentOrderTotalsAndState } from "../../services/order-lifecycle.service.ts";
import { buildPreparedStopItems } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";
import { formatStopCode } from "../../utils/order-code.ts";

type OrderRow = typeof parentOrders.$inferSelect;
type StopRow = typeof orderStops.$inferSelect;

export interface ReplacementStoreMatch {
  storeId: number;
  storeName: string;
  subtotalPiasters: number;
  commissionPiasters: number;
  driverPayStorePiasters: number;
  items: ReturnType<typeof buildPreparedStopItems>["items"];
}

export interface MatchParams {
  stopId: number;
  storeId: number;
  maxTotalPiasters: number;
  fallbackCommissionBps: number;
  now: Date;
}

/**
 * Whether one store can supply everything a failed stop was carrying, at a total no higher than the
 * customer agreed to for that stop. A store that carries only part of it is not a replacement: the
 * order would change shape without anyone asking.
 */
export async function matchStopItemsAtStore(
  tx: DbTransaction,
  params: MatchParams,
): Promise<ReplacementStoreMatch | null> {
  const oldItems = await tx
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderStopId, params.stopId));
  const wanted = oldItems.filter((item) => !item.isRemovedByStore);
  if (wanted.length === 0) {
    return null;
  }

  const [targetStore] = await tx
    .select({ store: stores, category: storeCategories })
    .from(stores)
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(eq(stores.id, params.storeId));
  if (!targetStore) {
    return null;
  }

  const targetProducts = await tx
    .select()
    .from(products)
    .where(
      and(
        eq(products.storeId, params.storeId),
        eq(products.isArchived, false),
        eq(products.isAvailable, true),
      ),
    );
  if (targetProducts.length === 0) {
    return null;
  }

  const targetVariants = await tx
    .select()
    .from(productVariants)
    .where(
      and(
        inArray(
          productVariants.productId,
          targetProducts.map((product) => product.id),
        ),
        eq(productVariants.isArchived, false),
        eq(productVariants.isAvailable, true),
      ),
    );

  const lines = [];
  for (const oldItem of wanted) {
    // The barcode comes first: it is the one identifier that survives a rename and does not depend
    // on either store having linked its product to the catalogue.
    const product =
      (oldItem.barcodeSnapshot
        ? targetProducts.find((row) => row.barcode === oldItem.barcodeSnapshot)
        : undefined) ??
      (oldItem.masterProductIdSnapshot !== null
        ? targetProducts.find((row) => row.masterProductId === oldItem.masterProductIdSnapshot)
        : undefined) ??
      targetProducts.find((row) =>
        row.name.toLowerCase().includes(oldItem.productNameSnapshot.toLowerCase()),
      );

    if (!product) {
      return null;
    }

    const variants = targetVariants.filter((variant) => variant.productId === product.id);
    const variant =
      variants.find((row) => row.label === oldItem.variantLabelSnapshot) ?? variants[0];
    if (!variant) {
      return null;
    }

    lines.push({ quantity: oldItem.quantity, notes: oldItem.notes, product, variant });
  }

  const prepared = buildPreparedStopItems(
    lines,
    targetStore.store.commissionBpsOverride,
    targetStore.category.defaultCommissionBps,
    params.fallbackCommissionBps,
    params.now,
  );

  // The customer must not pay more for the same order because a store let it down.
  if (prepared.subtotalPiasters > params.maxTotalPiasters) {
    return null;
  }

  return {
    storeId: targetStore.store.id,
    storeName: targetStore.store.name,
    subtotalPiasters: prepared.subtotalPiasters,
    commissionPiasters: prepared.commissionPiasters,
    driverPayStorePiasters: prepared.driverPayStorePiasters,
    items: prepared.items,
  };
}

/**
 * Finds the store that should take over a failed stop: same category, approved, open right now, not
 * already in the order, carrying every item of the stop, and no dearer than what the customer was
 * charged. Ranked by rating and then distance.
 */
export async function findReplacementStore(
  tx: DbTransaction,
  params: { order: OrderRow; stop: StopRow; fallbackCommissionBps: number; now: Date },
): Promise<ReplacementStoreMatch | null> {
  const [failedStore] = await tx
    .select()
    .from(stores)
    .where(eq(stores.id, params.stop.storeId));
  if (!failedStore) {
    return null;
  }

  const orderStopRows = await tx
    .select({ storeId: orderStops.storeId })
    .from(orderStops)
    .where(eq(orderStops.parentOrderId, params.order.id));
  const excludedStoreIds = [...new Set(orderStopRows.map((row) => row.storeId))];

  const candidateRows = await tx
    .select()
    .from(stores)
    .where(
      and(
        eq(stores.categoryId, failedStore.categoryId),
        eq(stores.isApproved, true),
        notInArray(stores.id, excludedStoreIds),
      ),
    );
  if (candidateRows.length === 0) {
    return null;
  }

  const openMap = await computeStoreOpenMap(tx, candidateRows, params.now);
  const ordered = candidateRows
    .filter((store) => openMap.get(store.id))
    .map((store) => ({
      store,
      distanceMeters: haversineDistanceMeters(
        params.order.addressSnapshot.lat,
        params.order.addressSnapshot.lng,
        store.lat,
        store.lng,
      ),
    }))
    .sort((a, b) => {
      if (b.store.ratingAvg !== a.store.ratingAvg) return b.store.ratingAvg - a.store.ratingAvg;
      if (b.store.ratingCount !== a.store.ratingCount) {
        return b.store.ratingCount - a.store.ratingCount;
      }
      return a.distanceMeters - b.distanceMeters;
    });

  for (const candidate of ordered) {
    const match = await matchStopItemsAtStore(tx, {
      stopId: params.stop.id,
      storeId: candidate.store.id,
      maxTotalPiasters: params.stop.originalSubtotalPiasters,
      fallbackCommissionBps: params.fallbackCommissionBps,
      now: params.now,
    });
    if (match) {
      return match;
    }
  }

  return null;
}

export interface StopRejectionResult {
  previousStatus: string;
  newStatus: string;
  order: OrderRow;
  oldStoreName: string;
  replacement: {
    newStopId: number;
    storeId: number;
    storeName: string;
    stopCode: string;
    slaDeadlineAt: Date;
  } | null;
  orderCancelled: boolean;
}

/**
 * Takes a stop out of the order and tries to hand the same items to another store of the same
 * category. A rejected store earns nothing and is paid nothing. When a store is found in its place
 * the new stop starts its own three-minute window; when none is found, or the attempts are used up,
 * the part is dropped, its value comes off the bill and the rest of the order carries on. The whole
 * order only dies when nothing is left of it.
 */
export async function rejectStopWithReplacement(
  tx: DbTransaction,
  params: {
    order: OrderRow;
    stop: StopRow;
    replacementAttempts: number;
    fallbackCommissionBps: number;
    storeSlaMinutes: number;
    reason: string;
    reasonCode: string;
    now: Date;
    actorUserId?: number;
    actorRole?: string;
  },
): Promise<StopRejectionResult> {
  const now = params.now;
  const [oldStore] = await tx
    .select({ name: stores.name })
    .from(stores)
    .where(eq(stores.id, params.stop.storeId));

  await tx
    .update(orderStops)
    .set({
      status: STOP_STATUSES.REJECTED,
      customerResolutionPending: false,
      subtotalPiasters: 0,
      commissionPiasters: 0,
      driverPayStorePiasters: 0,
      cancelReason: params.reason,
      cancelReasonCode: params.reasonCode,
      respondedAt: now,
      updatedAt: now,
    })
    .where(eq(orderStops.id, params.stop.id));

  let replacement: StopRejectionResult["replacement"] = null;

  if (params.stop.replacementAttempt < params.replacementAttempts) {
    const match = await findReplacementStore(tx, {
      order: params.order,
      stop: params.stop,
      fallbackCommissionBps: params.fallbackCommissionBps,
      now,
    });

    if (match) {
      const existingStops = await tx
        .select({ sequenceOrder: orderStops.sequenceOrder })
        .from(orderStops)
        .where(eq(orderStops.parentOrderId, params.order.id));
      const nextSequence = Math.max(...existingStops.map((row) => row.sequenceOrder)) + 1;

      const [newStop] = await tx
        .insert(orderStops)
        .values({
          parentOrderId: params.order.id,
          storeId: match.storeId,
          stopCode: formatStopCode(params.order.orderNumber, nextSequence),
          sequenceOrder: nextSequence,
          status: STOP_STATUSES.AWAITING_STORE,
          customerResolutionPending: false,
          originalSubtotalPiasters: match.subtotalPiasters,
          subtotalPiasters: match.subtotalPiasters,
          commissionPiasters: match.commissionPiasters,
          driverPayStorePiasters: match.driverPayStorePiasters,
          replacementAttempt: params.stop.replacementAttempt + 1,
          slaDeadlineAt: new Date(now.getTime() + params.storeSlaMinutes * 60 * 1000),
        })
        .returning();

      await tx
        .insert(orderItems)
        .values(match.items.map((item) => ({ orderStopId: newStop.id, ...item })));

      replacement = {
        newStopId: newStop.id,
        storeId: match.storeId,
        storeName: match.storeName,
        stopCode: newStop.stopCode,
        slaDeadlineAt: newStop.slaDeadlineAt,
      };
    }
  }

  const sync = await syncParentOrderTotalsAndState(tx, params.order.id, {
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    note: replacement
      ? `Stop ${params.stop.stopCode} moved from ${oldStore?.name ?? "store"} to ${replacement.storeName}`
      : `Stop ${params.stop.stopCode} dropped: ${params.reason}`,
    cancelReason: params.reason,
    now,
  });

  return {
    previousStatus: sync.previousStatus,
    newStatus: sync.newStatus,
    order: sync.order,
    oldStoreName: oldStore?.name ?? "",
    replacement,
    orderCancelled: sync.newStatus === PARENT_ORDER_STATUSES.CANCELLED,
  };
}
