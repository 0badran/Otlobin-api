import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../../db/index.ts";
import {
  cartItems,
  orderItems,
  orderStops,
  products,
  productVariants,
  storeCategories,
  stores,
} from "../../db/schema/index.ts";
import {
  buildCartPreview,
  getOrCreateCustomerCart,
  getPlatformSettingsRow,
} from "../../services/cart-pricing.service.ts";
import { customerCartView } from "../../services/customer-view.service.ts";
import { getCustomerOrderOrThrow } from "../../services/order-lifecycle.service.ts";
import { describeItemUnavailability } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";

/**
 * Why one line of a past order did not come back. The four catalogue reasons are the ones the cart
 * already speaks (PRODUCT_ARCHIVED, PRODUCT_PAUSED, VARIANT_ARCHIVED, VARIANT_PAUSED), so the app has
 * one vocabulary for "cannot be bought" and does not need a second table of meanings.
 */
export const REORDER_SKIP_REASONS = {
  ITEM_REMOVED: "ITEM_REMOVED",
  STORE_UNAVAILABLE: "STORE_UNAVAILABLE",
  STORE_CLOSED: "STORE_CLOSED",
  MAX_QTY_EXCEEDED: "MAX_QTY_EXCEEDED",
  MAX_STORES_EXCEEDED: "MAX_STORES_EXCEEDED",
  MULTI_STOP_NOT_ALLOWED: "MULTI_STOP_NOT_ALLOWED",
} as const;

export interface ReorderAddedLine {
  variantId: number;
  productId: number;
  productName: string;
  variantLabel: string;
  storeId: number;
  storeName: string;
  quantity: number;
}

export interface ReorderSkippedLine {
  variantId: number | null;
  productName: string;
  variantLabel: string;
  storeId: number;
  storeName: string | null;
  reason: string;
  message: string;
}

/**
 * Puts a past order's items back in the cart.
 *
 * It walks the order and the cart by the same rules the add-to-cart route enforces, and where one of
 * them says no the line is skipped and named in the answer instead of failing the whole reorder: a
 * past order can hold a size the store has since removed, and that must not stop the other lines.
 *
 * Nothing is invented. A line whose variant no longer exists cannot be added at all, and a line that
 * would go over the product's maximum is skipped rather than quietly cut down to the limit.
 */
export async function reorderCustomerOrder(customerId: number, orderId: number) {
  const settings = await getPlatformSettingsRow(db);

  const outcome = await db.transaction(async (tx) => {
    await getCustomerOrderOrThrow(tx, customerId, orderId);

    const lines = await tx
      .select({ item: orderItems, storeId: orderStops.storeId })
      .from(orderItems)
      .innerJoin(orderStops, eq(orderItems.orderStopId, orderStops.id))
      .where(eq(orderStops.parentOrderId, orderId))
      .orderBy(asc(orderStops.sequenceOrder), asc(orderItems.id));

    // One entry per variant, in the order the order had them: the cart holds one line per variant.
    const wanted = new Map<number, { quantity: number; notes: string | null }>();
    const added: ReorderAddedLine[] = [];
    const skipped: ReorderSkippedLine[] = [];

    for (const line of lines) {
      const variantId = line.item.variantId;
      if (variantId === null) {
        skipped.push({
          variantId: null,
          productName: line.item.productNameSnapshot,
          variantLabel: line.item.variantLabelSnapshot,
          storeId: line.storeId,
          storeName: null,
          reason: REORDER_SKIP_REASONS.ITEM_REMOVED,
          message: "This item is no longer in the store's catalogue",
        });
        continue;
      }
      const current = wanted.get(variantId);
      if (current) {
        current.quantity += line.item.quantity;
        current.notes = current.notes ?? line.item.notes;
      } else {
        wanted.set(variantId, { quantity: line.item.quantity, notes: line.item.notes });
      }
    }

    const variantIds = [...wanted.keys()];
    const catalogRows = variantIds.length
      ? await tx
          .select({
            variant: productVariants,
            product: products,
            store: stores,
            category: storeCategories,
          })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .innerJoin(stores, eq(products.storeId, stores.id))
          .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
          .where(inArray(productVariants.id, variantIds))
      : [];
    const catalog = new Map(catalogRows.map((row) => [row.variant.id, row]));

    const cart = await getOrCreateCustomerCart(tx, customerId);
    const existingItems = await tx
      .select({ cartItem: cartItems, category: storeCategories })
      .from(cartItems)
      .innerJoin(stores, eq(cartItems.storeId, stores.id))
      .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
      .where(eq(cartItems.cartId, cart.id));

    const existingByVariant = new Map(existingItems.map((i) => [i.cartItem.variantId, i.cartItem]));
    const cartStoreIds = new Set(existingItems.map((i) => i.cartItem.storeId));
    const cartAllowsMultiStop = existingItems.every((i) => i.category.allowMultiStop);

    const now = new Date();
    const storeRows = [...new Map(catalogRows.map((row) => [row.store.id, row.store])).values()];
    const openMap = await computeStoreOpenMap(tx, storeRows, now);

    for (const [variantId, want] of wanted) {
      const row = catalog.get(variantId);
      if (!row) {
        const line = lines.find((l) => l.item.variantId === variantId);
        skipped.push({
          variantId,
          productName: line?.item.productNameSnapshot ?? "",
          variantLabel: line?.item.variantLabelSnapshot ?? "",
          storeId: line?.storeId ?? 0,
          storeName: null,
          reason: REORDER_SKIP_REASONS.ITEM_REMOVED,
          message: "This item is no longer in the store's catalogue",
        });
        continue;
      }

      const skip = (reason: string, message: string) =>
        skipped.push({
          variantId,
          productName: row.product.name,
          variantLabel: row.variant.label,
          storeId: row.store.id,
          storeName: row.store.name,
          reason,
          message,
        });

      if (!row.store.isApproved) {
        skip(REORDER_SKIP_REASONS.STORE_UNAVAILABLE, "This store is not taking orders");
        continue;
      }
      if (!openMap.get(row.store.id)) {
        skip(REORDER_SKIP_REASONS.STORE_CLOSED, "This store is currently closed");
        continue;
      }
      if (!cartStoreIds.has(row.store.id) && cartStoreIds.size > 0) {
        if (!row.category.allowMultiStop || !cartAllowsMultiStop) {
          skip(
            REORDER_SKIP_REASONS.MULTI_STOP_NOT_ALLOWED,
            "This store category cannot be combined with the stores already in the cart",
          );
          continue;
        }
        if (cartStoreIds.size >= settings.maxStoresPerOrder) {
          skip(
            REORDER_SKIP_REASONS.MAX_STORES_EXCEEDED,
            `Cannot order from more than ${settings.maxStoresPerOrder} stores in one order`,
          );
          continue;
        }
      }

      const unavailability = describeItemUnavailability(row.product, row.variant);
      if (unavailability) {
        skip(unavailability.reason, unavailability.message);
        continue;
      }

      const existing = existingByVariant.get(variantId);
      const newQuantity = (existing?.quantity ?? 0) + want.quantity;
      if (row.product.maxQtyPerOrder !== null && newQuantity > row.product.maxQtyPerOrder) {
        skip(
          REORDER_SKIP_REASONS.MAX_QTY_EXCEEDED,
          `Maximum allowed quantity per order for this product is ${row.product.maxQtyPerOrder}`,
        );
        continue;
      }

      if (existing) {
        await tx
          .update(cartItems)
          .set({
            quantity: newQuantity,
            notes: want.notes ?? existing.notes,
            updatedAt: now,
          })
          .where(eq(cartItems.id, existing.id));
      } else {
        const [inserted] = await tx
          .insert(cartItems)
          .values({
            cartId: cart.id,
            storeId: row.store.id,
            productId: row.product.id,
            variantId: row.variant.id,
            quantity: newQuantity,
            notes: want.notes,
          })
          .returning();
        existingByVariant.set(variantId, inserted);
      }

      cartStoreIds.add(row.store.id);
      added.push({
        variantId: row.variant.id,
        productId: row.product.id,
        productName: row.product.name,
        variantLabel: row.variant.label,
        storeId: row.store.id,
        storeName: row.store.name,
        quantity: want.quantity,
      });
    }

    return { added, skipped };
  });

  const preview = await buildCartPreview(db, customerId);
  return {
    cart: customerCartView(preview),
    added: outcome.added,
    skipped: outcome.skipped,
  };
}
