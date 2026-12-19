import { and, eq, inArray, notInArray } from "drizzle-orm";
import {
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  orderItems,
  orderStops,
  parentOrders,
  products,
  productVariants,
  storeCategories,
  stores,
} from "../../db/schema/index.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { haversineDistanceMeters } from "../../services/geo.service.ts";
import {
  notifyOrderAvailableForDispatch,
  notifyStoreNewStop,
} from "../../services/notification.service.ts";
import {
  getCustomerDisplayStatus,
  getCustomerOrderOrThrow,
  syncParentOrderTotalsAndState,
} from "../../services/order-lifecycle.service.ts";
import { buildPreparedStopItems, getVariantNetPrice } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import { formatStopCode } from "../../utils/order-code.ts";

export async function getStopAlternatives(customerId: number, orderId: number, stopId: number) {
  const order = await getCustomerOrderOrThrow(db, customerId, orderId);

  const allStops = await db
    .select()
    .from(orderStops)
    .where(eq(orderStops.parentOrderId, order.id));
  const targetStop = allStops.find((s) => s.id === stopId);
  if (!targetStop) throw notFound("Order stop not found");

  const [failedStore] = await db.select().from(stores).where(eq(stores.id, targetStop.storeId));
  if (!failedStore) throw notFound("Store not found");

  const excludedStoreIds = [...new Set(allStops.map((s) => s.storeId))];
  const candidateRows = await db
    .select()
    .from(stores)
    .where(
      and(
        eq(stores.categoryId, failedStore.categoryId),
        eq(stores.isApproved, true),
        notInArray(stores.id, excludedStoreIds),
      ),
    );

  const openMap = await computeStoreOpenMap(db, candidateRows);

  return candidateRows
    .filter((s) => openMap.get(s.id))
    .map((s) => ({
      id: s.id,
      name: s.name,
      logoUrl: s.logoUrl,
      addressText: s.addressText,
      ratingAvg: s.ratingAvg,
      ratingCount: s.ratingCount,
      distanceMeters: haversineDistanceMeters(
        order.addressSnapshot.lat,
        order.addressSnapshot.lng,
        s.lat,
        s.lng,
      ),
    }))
    .sort((a, b) => {
      if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
      if (b.ratingCount !== a.ratingCount) return b.ratingCount - a.ratingCount;
      return a.distanceMeters - b.distanceMeters;
    });
}

export async function previewMatchedItemsForStore(
  customerId: number,
  orderId: number,
  stopId: number,
  targetStoreId: number,
) {
  await getCustomerOrderOrThrow(db, customerId, orderId);

  const oldItems = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderStopId, stopId));

  const targetProducts = await db
    .select()
    .from(products)
    .where(
      and(
        eq(products.storeId, targetStoreId),
        eq(products.isArchived, false),
        eq(products.isAvailable, true),
      ),
    );

  const targetProductIds = targetProducts.map((p) => p.id);
  const targetVariants =
    targetProductIds.length > 0
      ? await db
          .select()
          .from(productVariants)
          .where(
            and(
              inArray(productVariants.productId, targetProductIds),
              eq(productVariants.isArchived, false),
              eq(productVariants.isAvailable, true),
            ),
          )
      : [];

  const now = new Date();
  const matched: unknown[] = [];
  const unmatched: unknown[] = [];

  for (const oldItem of oldItems) {
    let candidateProduct =
      oldItem.masterProductIdSnapshot !== null
        ? targetProducts.find((p) => p.masterProductId === oldItem.masterProductIdSnapshot)
        : undefined;

    if (!candidateProduct && oldItem.barcodeSnapshot) {
      candidateProduct = targetProducts.find((p) => p.barcode === oldItem.barcodeSnapshot);
    }
    if (!candidateProduct) {
      const lowerName = oldItem.productNameSnapshot.toLowerCase();
      candidateProduct = targetProducts.find((p) => p.name.toLowerCase().includes(lowerName));
    }

    const prodVariants = candidateProduct
      ? targetVariants.filter((v) => v.productId === candidateProduct.id)
      : [];
    const matchingVariant =
      prodVariants.find((v) => v.label === oldItem.variantLabelSnapshot) ?? prodVariants[0];

    if (!candidateProduct || !matchingVariant) {
      unmatched.push(oldItem);
      continue;
    }

    const unitPrice = getVariantNetPrice(matchingVariant, now);

    matched.push({
      originalOrderItemId: oldItem.id,
      originalName: oldItem.productNameSnapshot,
      originalTotalPiasters: oldItem.totalPricePiasters,
      quantity: oldItem.quantity,
      matchedProductId: candidateProduct.id,
      matchedProductName: candidateProduct.name,
      matchedVariantId: matchingVariant.id,
      matchedVariantLabel: matchingVariant.label,
      newUnitPricePiasters: unitPrice,
      newTotalPricePiasters: unitPrice * oldItem.quantity,
    });
  }

  return { matched, unmatched };
}

export async function continueOrderAfterStopIssue(
  customerId: number,
  orderId: number,
  stopId: number,
) {
  const outcome = await db.transaction(async (tx) => {
    await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    const [stop] = await tx
      .select()
      .from(orderStops)
      .where(and(eq(orderStops.id, stopId), eq(orderStops.parentOrderId, orderId)))
      .for("update");
    if (!stop || !stop.customerResolutionPending) {
      throw badRequest("Stop does not require customer action", "NO_ACTION_REQUIRED");
    }

    const nextStopStatus =
      stop.status === STOP_STATUSES.AWAITING_CUSTOMER_ACTION
        ? stop.subtotalPiasters > 0
          ? STOP_STATUSES.ACCEPTED
          : STOP_STATUSES.CUSTOMER_CANCELLED
        : stop.status;

    await tx
      .update(orderStops)
      .set({
        status: nextStopStatus,
        customerResolutionPending: false,
        updatedAt: new Date(),
      })
      .where(eq(orderStops.id, stopId));

    return syncParentOrderTotalsAndState(tx, orderId, {
      actorUserId: customerId,
      actorRole: USER_ROLES.CUSTOMER,
      note: "Customer opted to continue",
    });
  });

  if (outcome.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
    await notifyOrderAvailableForDispatch(outcome.order);
  }

  return {
    ...outcome.order,
    displayStatus: getCustomerDisplayStatus(outcome.order.status),
  };
}

export async function replaceStalledStop(
  customerId: number,
  orderId: number,
  stopId: number,
  newStoreId: number,
  items: Array<{ variantId: number; quantity: number; notes?: string }>,
) {
  const outcome = await db.transaction(async (tx) => {
    const settings = await getPlatformSettingsRow(tx);
    const order = await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    const [oldStop] = await tx
      .select()
      .from(orderStops)
      .where(and(eq(orderStops.id, stopId), eq(orderStops.parentOrderId, orderId)))
      .for("update");
    if (!oldStop || !oldStop.customerResolutionPending) {
      throw badRequest("Stop cannot be replaced right now", "NO_ACTION_REQUIRED");
    }

    const allExistingStops = await tx
      .select()
      .from(orderStops)
      .where(eq(orderStops.parentOrderId, orderId));
    if (allExistingStops.some((s) => s.storeId === newStoreId)) {
      throw badRequest("Selected store is already part of this order", "DUPLICATE_STORE_IN_ORDER");
    }

    const [oldStore] = await tx.select().from(stores).where(eq(stores.id, oldStop.storeId));
    const [newStoreRow] = await tx
      .select({ store: stores, category: storeCategories })
      .from(stores)
      .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
      .where(and(eq(stores.id, newStoreId), eq(stores.isApproved, true)));

    if (!newStoreRow || !oldStore || newStoreRow.store.categoryId !== oldStore.categoryId) {
      throw badRequest(
        "Replacement store must be an approved store in the same category",
        "INVALID_REPLACEMENT_STORE",
      );
    }

    const now = new Date();
    const openMap = await computeStoreOpenMap(tx, [newStoreRow.store], now);
    if (!openMap.get(newStoreId)) {
      throw badRequest("Selected replacement store is currently closed", "STORE_CLOSED");
    }

    const variantIds = items.map((i) => i.variantId);
    if (new Set(variantIds).size !== variantIds.length) {
      throw badRequest("Duplicate variantId entries are not allowed", "DUPLICATE_VARIANT");
    }

    const variantRows = await tx
      .select({ variant: productVariants, product: products })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(inArray(productVariants.id, variantIds), eq(products.storeId, newStoreId)));

    if (variantRows.length !== variantIds.length) {
      throw badRequest("Some selected items do not belong to the replacement store", "INVALID_ITEMS");
    }

    const lines = items.map((reqItem) => {
      const found = variantRows.find((r) => r.variant.id === reqItem.variantId)!;
      return {
        quantity: reqItem.quantity,
        notes: reqItem.notes,
        product: found.product,
        variant: found.variant,
      };
    });

    const prepared = buildPreparedStopItems(
      lines,
      newStoreRow.store.commissionBpsOverride,
      newStoreRow.category.defaultCommissionBps,
      settings.fallbackCommissionBps,
      now,
    );

    const oldStopNextStatus =
      oldStop.status === STOP_STATUSES.AWAITING_CUSTOMER_ACTION
        ? STOP_STATUSES.CUSTOMER_CANCELLED
        : oldStop.status;

    await tx
      .update(orderStops)
      .set({
        status: oldStopNextStatus,
        customerResolutionPending: false,
        subtotalPiasters: 0,
        commissionPiasters: 0,
        driverPayStorePiasters: 0,
        cancelReason: `Replaced with store ${newStoreRow.store.name}`,
        updatedAt: now,
      })
      .where(eq(orderStops.id, oldStop.id));

    const nextSequence = Math.max(...allExistingStops.map((s) => s.sequenceOrder)) + 1;
    const [newStop] = await tx
      .insert(orderStops)
      .values({
        parentOrderId: orderId,
        storeId: newStoreId,
        stopCode: formatStopCode(order.orderNumber, nextSequence),
        sequenceOrder: nextSequence,
        status: STOP_STATUSES.AWAITING_STORE,
        customerResolutionPending: false,
        originalSubtotalPiasters: prepared.subtotalPiasters,
        subtotalPiasters: prepared.subtotalPiasters,
        commissionPiasters: prepared.commissionPiasters,
        driverPayStorePiasters: prepared.driverPayStorePiasters,
        slaDeadlineAt: new Date(now.getTime() + settings.storeSlaMinutes * 60 * 1000),
      })
      .returning();

    await tx.insert(orderItems).values(
      prepared.items.map((item) => ({ orderStopId: newStop.id, ...item })),
    );

    const syncResult = await syncParentOrderTotalsAndState(tx, orderId, {
      actorUserId: customerId,
      actorRole: USER_ROLES.CUSTOMER,
      note: `Replaced store ${oldStore.name} with ${newStoreRow.store.name}`,
      now,
    });

    return { syncResult, newStop };
  });

  await notifyStoreNewStop(
    outcome.newStop.storeId,
    {
      parentOrderId: outcome.syncResult.order.id,
      orderNumber: outcome.syncResult.order.orderNumber,
      stopId: outcome.newStop.id,
      stopCode: outcome.newStop.stopCode,
      slaDeadlineAt: outcome.newStop.slaDeadlineAt,
    },
    "Otlob In - طلب بديل جديد",
  );

  return {
    order: {
      ...outcome.syncResult.order,
      displayStatus: getCustomerDisplayStatus(outcome.syncResult.order.status),
    },
    newStop: outcome.newStop,
  };
}
