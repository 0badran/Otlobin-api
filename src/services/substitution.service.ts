import { and, eq, inArray, lte } from "drizzle-orm";
import {
  GOODS_TAKEN_STOP_STATUSES,
  PARENT_ORDER_STATUSES,
  SUBSTITUTION_DECISION_STATUSES,
  SUBSTITUTION_PREFERENCES,
} from "../config/constants.ts";
import { db, type DbTransaction } from "../db/index.ts";
import {
  orderItemSubstitutions,
  orderItems,
  orderStops,
  parentOrders,
  products,
  productVariants,
  stores,
} from "../db/schema/index.ts";
import { badRequest, conflict, notFound } from "../utils/errors.ts";
import { getPlatformSettingsRow } from "./cart-pricing.service.ts";
import { getCustomerOrderOrThrow, syncParentOrderTotalsAndState } from "./order-lifecycle.service.ts";
import { computeCommissionPiasters, getVariantNetPrice } from "./pricing.service.ts";

export interface UnavailableItemInput {
  orderItemId: number;
  substituteVariantId?: number;
}

export interface PendingItemDecision {
  substitutionId: number;
  orderItemId: number;
  itemName: string;
  quantity: number;
  substituteName: string;
  substituteUnitPricePiasters: number;
  originalUnitPricePiasters: number;
  expiresAt: Date;
}

export interface AppliedItemDecision {
  orderItemId: number;
  itemName: string;
  substituteName: string;
  quantity: number;
  originalUnitPricePiasters: number;
  chargedUnitPricePiasters: number;
}

export interface RefundedItemDecision {
  orderItemId: number;
  itemName: string;
  quantity: number;
  refundPiasters: number;
}

export interface UnavailabilityOutcome {
  stopId: number;
  pending: PendingItemDecision[];
  applied: AppliedItemDecision[];
  refunded: RefundedItemDecision[];
}

interface ResolvedSubstitute {
  productId: number;
  variantId: number;
  name: string;
  unitPricePiasters: number;
}

/**
 * Rebuilds a stop's money from the lines it still supplies. Everything downstream reads the stop,
 * never the items, so a change to one line has exactly one place to land.
 */
export async function recomputeStopTotals(tx: DbTransaction, stopId: number, now: Date = new Date()) {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderStopId, stopId));
  const supplied = items.filter((item) => !item.isRemovedByStore);
  const subtotalPiasters = supplied.reduce((sum, item) => sum + item.totalPricePiasters, 0);
  const commissionPiasters = supplied.reduce((sum, item) => sum + item.commissionPiasters, 0);

  const [stop] = await tx
    .update(orderStops)
    .set({
      subtotalPiasters,
      commissionPiasters,
      driverPayStorePiasters: subtotalPiasters - commissionPiasters,
      updatedAt: now,
    })
    .where(eq(orderStops.id, stopId))
    .returning();

  return stop;
}

/**
 * The substitute a store proposes must be a live item of that same store. Its price is read from the
 * catalogue, never taken from the request, so a store cannot name a price of its own.
 */
async function resolveSubstitute(
  tx: DbTransaction,
  storeId: number,
  variantId: number,
  now: Date,
): Promise<ResolvedSubstitute> {
  const [row] = await tx
    .select({ product: products, variant: productVariants })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(productVariants.id, variantId),
        eq(products.storeId, storeId),
        eq(products.isArchived, false),
        eq(products.isAvailable, true),
        eq(productVariants.isArchived, false),
        eq(productVariants.isAvailable, true),
      ),
    );

  if (!row) {
    throw badRequest(
      "The proposed substitute is not an available item of this store",
      "INVALID_SUBSTITUTE",
    );
  }

  return {
    productId: row.product.id,
    variantId: row.variant.id,
    name: `${row.product.name} - ${row.variant.label}`,
    unitPricePiasters: getVariantNetPrice(row.variant, now),
  };
}

/**
 * Puts the substitute on the line at the price the customer may be charged: never more than he
 * agreed to for the original item. When the substitute costs more, the store absorbs the difference
 * because it is paid this line's value minus commission, not the substitute's shelf price.
 */
async function applySubstitute(
  tx: DbTransaction,
  item: typeof orderItems.$inferSelect,
  substitute: ResolvedSubstitute,
  now: Date,
): Promise<{ chargedUnitPricePiasters: number; lineTotalPiasters: number }> {
  const chargedUnitPricePiasters = Math.min(
    item.finalUnitPricePiasters,
    substitute.unitPricePiasters,
  );
  const lineTotalPiasters = chargedUnitPricePiasters * item.quantity;
  const commissionPiasters = computeCommissionPiasters(
    lineTotalPiasters,
    item.commissionRateBpsSnapshot,
  );

  await tx
    .update(orderItems)
    .set({
      finalUnitPricePiasters: chargedUnitPricePiasters,
      totalPricePiasters: lineTotalPiasters,
      commissionPiasters,
      isSubstituted: true,
    })
    .where(eq(orderItems.id, item.id));

  return { chargedUnitPricePiasters, lineTotalPiasters };
}

async function removeItem(tx: DbTransaction, itemId: number, now: Date): Promise<void> {
  await tx
    .update(orderItems)
    .set({ isRemovedByStore: true })
    .where(eq(orderItems.id, itemId));
}

/**
 * Records one item a store cannot supply and does whatever the order's stored preference says:
 * substitute it, refund it, or leave it pending for the customer to answer within the window. A
 * pending decision never holds the order up; only that one line waits.
 */
export async function applyStopItemUnavailability(
  tx: DbTransaction,
  params: {
    order: typeof parentOrders.$inferSelect;
    stop: typeof orderStops.$inferSelect;
    unavailableItems: UnavailableItemInput[];
    now?: Date;
  },
): Promise<UnavailabilityOutcome> {
  const now = params.now ?? new Date();
  const settings = await getPlatformSettingsRow(tx);
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderStopId, params.stop.id));
  const preference = params.order.substitutionPreference;
  const outcome: UnavailabilityOutcome = {
    stopId: params.stop.id,
    pending: [],
    applied: [],
    refunded: [],
  };

  const seen = new Set<number>();
  const unavailableProductIds = new Set<number>();
  for (const input of params.unavailableItems) {
    if (seen.has(input.orderItemId)) {
      throw badRequest("The same item is listed twice", "DUPLICATE_ITEM");
    }
    seen.add(input.orderItemId);

    const item = items.find((row) => row.id === input.orderItemId);
    if (!item) {
      throw badRequest("Item does not belong to this stop", "ITEM_NOT_FOUND");
    }
    if (item.isRemovedByStore) {
      continue;
    }
    if (item.productId !== null) {
      unavailableProductIds.add(item.productId);
    }

    const [alreadyDecided] = await tx
      .select({ id: orderItemSubstitutions.id })
      .from(orderItemSubstitutions)
      .where(eq(orderItemSubstitutions.orderItemId, item.id));
    if (alreadyDecided) {
      throw conflict("This item has already been decided", "ITEM_ALREADY_DECIDED");
    }

    const substitute = input.substituteVariantId
      ? await resolveSubstitute(tx, params.stop.storeId, input.substituteVariantId, now)
      : null;

    const record = {
      parentOrderId: params.order.id,
      orderStopId: params.stop.id,
      orderItemId: item.id,
      preference,
      originalUnitPricePiasters: item.finalUnitPricePiasters,
      substituteProductId: substitute?.productId ?? null,
      substituteVariantId: substitute?.variantId ?? null,
      substituteNameSnapshot: substitute?.name ?? null,
      substituteUnitPricePiasters: substitute?.unitPricePiasters ?? null,
    };

    const wantsAsk = preference === SUBSTITUTION_PREFERENCES.ASK && substitute !== null;
    const wantsSubstitute =
      preference === SUBSTITUTION_PREFERENCES.SUBSTITUTE && substitute !== null;

    if (wantsAsk) {
      const expiresAt = new Date(now.getTime() + settings.substitutionDecisionMinutes * 60 * 1000);
      const [row] = await tx
        .insert(orderItemSubstitutions)
        .values({
          ...record,
          status: SUBSTITUTION_DECISION_STATUSES.PENDING,
          expiresAt,
        })
        .returning();

      outcome.pending.push({
        substitutionId: row.id,
        orderItemId: item.id,
        itemName: item.productNameSnapshot,
        quantity: item.quantity,
        substituteName: substitute!.name,
        substituteUnitPricePiasters: substitute!.unitPricePiasters,
        originalUnitPricePiasters: item.finalUnitPricePiasters,
        expiresAt,
      });
      continue;
    }

    if (wantsSubstitute) {
      const applied = await applySubstitute(tx, item, substitute!, now);
      await tx.insert(orderItemSubstitutions).values({
        ...record,
        status: SUBSTITUTION_DECISION_STATUSES.APPLIED,
        chargedUnitPricePiasters: applied.chargedUnitPricePiasters,
        resolvedAt: now,
      });

      outcome.applied.push({
        orderItemId: item.id,
        itemName: item.productNameSnapshot,
        substituteName: substitute!.name,
        quantity: item.quantity,
        originalUnitPricePiasters: item.finalUnitPricePiasters,
        chargedUnitPricePiasters: applied.chargedUnitPricePiasters,
      });
      continue;
    }

    // Refund, or a shortage with nothing to offer: the line comes off and its value off the bill.
    await removeItem(tx, item.id, now);
    await tx.insert(orderItemSubstitutions).values({
      ...record,
      status: SUBSTITUTION_DECISION_STATUSES.REFUNDED,
      resolvedAt: now,
    });

    outcome.refunded.push({
      orderItemId: item.id,
      itemName: item.productNameSnapshot,
      quantity: item.quantity,
      refundPiasters: item.totalPricePiasters,
    });
  }

  // The store's own catalogue follows its answer: an item it could not supply is not on sale there.
  if (unavailableProductIds.size > 0) {
    await tx
      .update(products)
      .set({ isAvailable: false, updatedAt: now })
      .where(
        and(
          eq(products.storeId, params.stop.storeId),
          inArray(products.id, [...unavailableProductIds]),
        ),
      );
  }

  return outcome;
}

async function resolveDecisionRow(
  tx: DbTransaction,
  row: typeof orderItemSubstitutions.$inferSelect,
  action: "substitute" | "refund",
  now: Date,
): Promise<void> {
  const [item] = await tx.select().from(orderItems).where(eq(orderItems.id, row.orderItemId));
  if (!item) {
    throw notFound("Order item not found");
  }

  if (action === "substitute") {
    if (
      row.substituteProductId === null ||
      row.substituteVariantId === null ||
      row.substituteUnitPricePiasters === null ||
      row.substituteNameSnapshot === null
    ) {
      throw badRequest("No substitute was proposed for this item", "NO_SUBSTITUTE_PROPOSED");
    }
    const [product] = await tx
      .select()
      .from(products)
      .where(eq(products.id, row.substituteProductId));
    const [variant] = await tx
      .select()
      .from(productVariants)
      .where(eq(productVariants.id, row.substituteVariantId));
    if (!product || !variant) {
      throw badRequest("The proposed substitute no longer exists", "SUBSTITUTE_UNAVAILABLE");
    }

    await applySubstitute(
      tx,
      item,
      {
        productId: product.id,
        variantId: variant.id,
        name: row.substituteNameSnapshot,
        unitPricePiasters: row.substituteUnitPricePiasters,
      },
      now,
    );
    await tx
      .update(orderItemSubstitutions)
      .set({
        status: SUBSTITUTION_DECISION_STATUSES.APPLIED,
        chargedUnitPricePiasters: Math.min(
          row.originalUnitPricePiasters,
          row.substituteUnitPricePiasters,
        ),
        resolvedAt: now,
        updatedAt: now,
      })
      .where(eq(orderItemSubstitutions.id, row.id));
    return;
  }

  await removeItem(tx, item.id, now);
  await tx
    .update(orderItemSubstitutions)
    .set({
      status: SUBSTITUTION_DECISION_STATUSES.REFUNDED,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(eq(orderItemSubstitutions.id, row.id));
}

/**
 * The customer's answer to one pending item. It counts only while the store still holds the goods:
 * from the moment the driver has them, the decision is closed and the item stays a refund.
 */
export async function resolveItemDecision(
  customerId: number,
  orderId: number,
  substitutionId: number,
  action: "substitute" | "refund",
) {
  return db.transaction(async (tx) => {
    await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    const [row] = await tx
      .select()
      .from(orderItemSubstitutions)
      .where(
        and(
          eq(orderItemSubstitutions.id, substitutionId),
          eq(orderItemSubstitutions.parentOrderId, orderId),
        ),
      )
      .for("update");
    if (!row) throw notFound("Item decision not found");

    // The handover closes the question before anything else: once the driver has the goods, an
    // answer cannot change the bill the store is about to be paid on.
    const [stop] = await tx
      .select()
      .from(orderStops)
      .where(eq(orderStops.id, row.orderStopId))
      .for("update");
    if (!stop) throw notFound("Order stop not found");
    if ((GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(stop.status)) {
      throw conflict(
        "The store has already handed this part of the order to the driver",
        "SUBSTITUTION_WINDOW_CLOSED",
      );
    }
    if (row.status !== SUBSTITUTION_DECISION_STATUSES.PENDING) {
      throw conflict("This item has already been decided", "DECISION_ALREADY_RESOLVED", {
        status: row.status,
      });
    }

    const now = new Date();
    await resolveDecisionRow(tx, row, action, now);
    await recomputeStopTotals(tx, stop.id, now);

    const sync = await syncParentOrderTotalsAndState(tx, orderId, {
      actorUserId: customerId,
      note:
        action === "substitute"
          ? "Customer accepted the proposed substitute"
          : "Customer took a refund for one item",
      now,
    });

    const [item] = await tx.select().from(orderItems).where(eq(orderItems.id, row.orderItemId));
    const [store] = await tx
      .select({ name: stores.name })
      .from(stores)
      .where(eq(stores.id, stop.storeId));

    return {
      order: sync.order,
      action,
      itemName: item?.productNameSnapshot ?? "",
      substituteName: row.substituteNameSnapshot,
      chargedUnitPricePiasters: item?.finalUnitPricePiasters ?? 0,
      quantity: item?.quantity ?? 0,
      storeName: store?.name ?? null,
    };
  });
}

/**
 * Forces every pending item of one stop to a refund. Used when the store hands the goods over: the
 * payout it is about to receive must not include a line whose fate was still open.
 */
export async function forceRefundPendingItemsForStop(
  tx: DbTransaction,
  stopId: number,
  now: Date = new Date(),
): Promise<number> {
  const pending = await tx
    .select()
    .from(orderItemSubstitutions)
    .where(
      and(
        eq(orderItemSubstitutions.orderStopId, stopId),
        eq(orderItemSubstitutions.status, SUBSTITUTION_DECISION_STATUSES.PENDING),
      ),
    );

  for (const row of pending) {
    await resolveDecisionRow(tx, row, "refund", now);
  }
  if (pending.length > 0) {
    await recomputeStopTotals(tx, stopId, now);
  }
  return pending.length;
}

export interface ExpiredItemDecision {
  substitutionId: number;
  parentOrderId: number;
  customerId: number;
  orderNumber: string;
  itemName: string;
  refundPiasters: number;
}

/**
 * One pass of the ten-minute window: an unanswered item refunds itself and the order carries on.
 */
export async function expirePendingItemDecisions(
  now: Date = new Date(),
): Promise<ExpiredItemDecision[]> {
  return db.transaction(async (tx) => {
    const locked = await tx
      .select()
      .from(orderItemSubstitutions)
      .where(
        and(
          eq(orderItemSubstitutions.status, SUBSTITUTION_DECISION_STATUSES.PENDING),
          lte(orderItemSubstitutions.expiresAt, now),
        ),
      )
      .for("update", { skipLocked: true })
      .limit(50);

    const closed: ExpiredItemDecision[] = [];
    for (const row of locked) {
      const [item] = await tx.select().from(orderItems).where(eq(orderItems.id, row.orderItemId));
      await resolveDecisionRow(tx, row, "refund", now);
      await recomputeStopTotals(tx, row.orderStopId, now);

      const [order] = await tx
        .select()
        .from(parentOrders)
        .where(eq(parentOrders.id, row.parentOrderId));

      const stillLive =
        order &&
        order.status !== PARENT_ORDER_STATUSES.CANCELLED &&
        order.status !== PARENT_ORDER_STATUSES.DELIVERED &&
        order.status !== PARENT_ORDER_STATUSES.RETURNED;

      if (stillLive) {
        await syncParentOrderTotalsAndState(tx, row.parentOrderId, {
          actorRole: "system",
          note: "Item decision window closed; the item was refunded",
          now,
        });
      }

      closed.push({
        substitutionId: row.id,
        parentOrderId: row.parentOrderId,
        customerId: order?.customerId ?? 0,
        orderNumber: order?.orderNumber ?? "",
        itemName: item?.productNameSnapshot ?? "",
        refundPiasters: item?.totalPricePiasters ?? 0,
      });
    }

    return closed;
  });
}
