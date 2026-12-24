import { and, eq, inArray } from "drizzle-orm";
import {
  SUBSTITUTION_DECISION_STATUSES,
  SUBSTITUTION_PREFERENCES,
} from "../config/constants.ts";
import { type DbTransaction } from "../db/index.ts";
import {
  orderItemSubstitutions,
  orderItems,
  orderStops,
  parentOrders,
  products,
  productVariants,
} from "../db/schema/index.ts";
import { badRequest, conflict } from "../utils/errors.ts";
import { computeCommissionPiasters, getVariantNetPrice } from "./pricing.service.ts";

export interface UnavailableItemInput {
  orderItemId: number;
  substituteVariantId?: number;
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
 * Puts the substitute on the line at the price the customer may be charged. Only substitutes priced
 * at or below the original item are applied; more expensive substitutes are refunded instead.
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
 * substitute it (only when the proposed substitute costs the same or less), or refund it.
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
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderStopId, params.stop.id));
  const preference = params.order.substitutionPreference;
  const outcome: UnavailabilityOutcome = {
    stopId: params.stop.id,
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

    const wantsSubstitute =
      preference === SUBSTITUTION_PREFERENCES.SUBSTITUTE &&
      substitute !== null &&
      substitute.unitPricePiasters <= item.finalUnitPricePiasters;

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

    // Refund, no substitute proposed, or proposed substitute costs more: remove the line and refund it.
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
