import {
  DISCOUNT_TYPES,
  type AutoResolutionMode,
  type DiscountType,
} from "../config/constants.ts";
import { badRequest } from "../utils/errors.ts";

/**
 * Computes net unit price in piasters after validating active discounts.
 */
export function computeDiscountedUnitPrice(
  pricePiasters: number,
  discountType: DiscountType,
  discountValue: number,
  discountEndsAt: Date | null,
  now: Date = new Date(),
): number {
  if (discountType === DISCOUNT_TYPES.NONE || discountValue <= 0) {
    return pricePiasters;
  }
  if (discountEndsAt && discountEndsAt.getTime() <= now.getTime()) {
    return pricePiasters;
  }

  if (discountType === DISCOUNT_TYPES.PERCENTAGE) {
    const clampedPercent = Math.min(100, Math.max(0, discountValue));
    const discountAmount = Math.round((pricePiasters * clampedPercent) / 100);
    return Math.max(0, pricePiasters - discountAmount);
  }

  if (discountType === DISCOUNT_TYPES.FIXED) {
    return Math.max(0, pricePiasters - discountValue);
  }

  return pricePiasters;
}

export interface DiscountedVariantInput {
  pricePiasters: number;
  discountType: string;
  discountValue: number;
  discountEndsAt: Date | null;
}

/**
 * Computes net unit price in piasters for a variant object.
 */
export function getVariantNetPrice(variant: DiscountedVariantInput, now: Date = new Date()): number {
  return computeDiscountedUnitPrice(
    variant.pricePiasters,
    variant.discountType as DiscountType,
    variant.discountValue,
    variant.discountEndsAt,
    now,
  );
}

/**
 * Checks whether both a product and its variant are unarchived and available.
 */
export function isCatalogItemAvailable(
  product: { isArchived: boolean; isAvailable: boolean },
  variant: { isArchived: boolean; isAvailable: boolean },
): boolean {
  return !product.isArchived && !variant.isArchived && product.isAvailable && variant.isAvailable;
}

export const ITEM_UNAVAILABILITY_REASONS = {
  PRODUCT_ARCHIVED: "PRODUCT_ARCHIVED",
  PRODUCT_PAUSED: "PRODUCT_PAUSED",
  VARIANT_ARCHIVED: "VARIANT_ARCHIVED",
  VARIANT_PAUSED: "VARIANT_PAUSED",
} as const;
export type ItemUnavailabilityReason =
  (typeof ITEM_UNAVAILABILITY_REASONS)[keyof typeof ITEM_UNAVAILABILITY_REASONS];

export interface ItemUnavailability {
  reason: ItemUnavailabilityReason;
  message: string;
}

/**
 * Why one cart line cannot be bought right now, in the form the app shows. The product side wins
 * over the variant side: a product the store archived explains more than a size it paused.
 */
export function describeItemUnavailability(
  product: { isArchived: boolean; isAvailable: boolean },
  variant: { isArchived: boolean; isAvailable: boolean },
): ItemUnavailability | null {
  if (product.isArchived) {
    return {
      reason: ITEM_UNAVAILABILITY_REASONS.PRODUCT_ARCHIVED,
      message: "The store removed this product from its catalogue",
    };
  }
  if (!product.isAvailable) {
    return {
      reason: ITEM_UNAVAILABILITY_REASONS.PRODUCT_PAUSED,
      message: "The store paused this product",
    };
  }
  if (variant.isArchived) {
    return {
      reason: ITEM_UNAVAILABILITY_REASONS.VARIANT_ARCHIVED,
      message: "The store removed this size from its catalogue",
    };
  }
  if (!variant.isAvailable) {
    return {
      reason: ITEM_UNAVAILABILITY_REASONS.VARIANT_PAUSED,
      message: "This size is out of stock",
    };
  }
  return null;
}

/**
 * Validates that requested quantity does not exceed the product's per-order limit.
 */
export function assertMaxQtyPerOrder(
  maxQtyPerOrder: number | null,
  quantity: number,
  message = `Maximum allowed quantity per order is ${maxQtyPerOrder}`,
): void {
  if (maxQtyPerOrder !== null && quantity > maxQtyPerOrder) {
    throw badRequest(message, "MAX_QTY_EXCEEDED");
  }
}

/**
 * Estimates total delivery time in minutes based on active stops count.
 */
export function computeEstimatedDeliveryMinutes(
  stopsCount: number,
  baseMinutes: number = 25,
  extraStopMinutes: number = 12,
): number {
  return stopsCount > 0 ? baseMinutes + Math.max(0, stopsCount - 1) * extraStopMinutes : 0;
}

/**
 * Sums base and extra-stop delivery fees in piasters for an order.
 */
export function getOrderDeliveryFeeTotal(order: {
  baseDeliveryFeePiasters: number;
  extraStopsFeePiasters: number;
}): number {
  return order.baseDeliveryFeePiasters + order.extraStopsFeePiasters;
}

/**
 * Resolves commission rate in basis points (100 bps = 1%) using product -> store -> category -> fallback priority.
 */
export function resolveCommissionBps(
  productOverrideBps: number | null,
  storeOverrideBps: number | null,
  categoryDefaultBps: number | null,
  fallbackBps: number,
): number {
  return productOverrideBps ?? storeOverrideBps ?? categoryDefaultBps ?? fallbackBps;
}

/**
 * Computes commission amount in piasters from a line total and basis-point rate.
 */
export function computeCommissionPiasters(lineTotalPiasters: number, commissionBps: number): number {
  return Math.round((lineTotalPiasters * commissionBps) / 10_000);
}

/**
 * Computes base + extra store fees in piasters for the number of active stops.
 */
export function computeDeliveryFees(
  activeStopsCount: number,
  baseDeliveryFeePiasters: number,
  extraStoreFeePiasters: number,
): { baseDeliveryFeePiasters: number; extraStopsFeePiasters: number; totalDeliveryFeePiasters: number } {
  if (activeStopsCount <= 0) {
    return {
      baseDeliveryFeePiasters: 0,
      extraStopsFeePiasters: 0,
      totalDeliveryFeePiasters: 0,
    };
  }
  const extraStopsFeePiasters = Math.max(0, activeStopsCount - 1) * extraStoreFeePiasters;
  return {
    baseDeliveryFeePiasters,
    extraStopsFeePiasters,
    totalDeliveryFeePiasters: baseDeliveryFeePiasters + extraStopsFeePiasters,
  };
}

export interface StopLineInput {
  quantity: number;
  notes?: string | null;
  product: {
    id: number;
    masterProductId: number | null;
    barcode: string | null;
    name: string;
    isAvailable: boolean;
    isArchived: boolean;
    commissionBpsOverride: number | null;
    maxQtyPerOrder: number | null;
  };
  variant: {
    id: number;
    label: string;
    unitType: string;
    pricePiasters: number;
    discountType: string;
    discountValue: number;
    discountEndsAt: Date | null;
    isAvailable: boolean;
    isArchived: boolean;
  };
}

export interface PreparedStopItem {
  productId: number;
  variantId: number;
  masterProductIdSnapshot: number | null;
  barcodeSnapshot: string | null;
  productNameSnapshot: string;
  variantLabelSnapshot: string;
  unitTypeSnapshot: string;
  quantity: number;
  notes: string | null;
  unitPricePiasters: number;
  finalUnitPricePiasters: number;
  totalPricePiasters: number;
  commissionRateBpsSnapshot: number;
  commissionPiasters: number;
}

/**
 * Validates availability/max-qty and computes net prices + commission snapshots for a stop's items.
 */
export function buildPreparedStopItems(
  lines: StopLineInput[],
  storeCommissionOverrideBps: number | null,
  categoryDefaultBps: number | null,
  fallbackBps: number,
  now: Date = new Date(),
): {
  items: PreparedStopItem[];
  subtotalPiasters: number;
  commissionPiasters: number;
  driverPayStorePiasters: number;
} {
  let subtotalPiasters = 0;
  let commissionPiasters = 0;

  const items = lines.map(({ quantity, notes, product, variant }) => {
    if (!isCatalogItemAvailable(product, variant)) {
      throw badRequest(`Product "${product.name}" is unavailable`, "PRODUCT_UNAVAILABLE");
    }
    assertMaxQtyPerOrder(
      product.maxQtyPerOrder,
      quantity,
      `Max quantity for "${product.name}" is ${product.maxQtyPerOrder}`,
    );

    const finalUnit = getVariantNetPrice(variant, now);
    const totalPrice = finalUnit * quantity;
    const rateBps = resolveCommissionBps(
      product.commissionBpsOverride,
      storeCommissionOverrideBps,
      categoryDefaultBps,
      fallbackBps,
    );
    const commission = computeCommissionPiasters(totalPrice, rateBps);

    subtotalPiasters += totalPrice;
    commissionPiasters += commission;

    return {
      productId: product.id,
      variantId: variant.id,
      masterProductIdSnapshot: product.masterProductId,
      barcodeSnapshot: product.barcode,
      productNameSnapshot: product.name,
      variantLabelSnapshot: variant.label,
      unitTypeSnapshot: variant.unitType,
      quantity,
      notes: notes ?? null,
      unitPricePiasters: variant.pricePiasters,
      finalUnitPricePiasters: finalUnit,
      totalPricePiasters: totalPrice,
      commissionRateBpsSnapshot: rateBps,
      commissionPiasters: commission,
    };
  });

  return {
    items,
    subtotalPiasters,
    commissionPiasters,
    driverPayStorePiasters: subtotalPiasters - commissionPiasters,
  };
}
