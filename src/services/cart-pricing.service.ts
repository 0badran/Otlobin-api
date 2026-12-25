import { and, eq, inArray, sql } from "drizzle-orm";
import { PARENT_ORDER_STATUSES } from "../config/constants.ts";
import { db, type DbOrTx } from "../db/index.ts";
import {
  addresses,
  cartItems,
  carts,
  deliveryAreas,
  deliveryZones,
  parentOrders,
  platformSettings,
  productImages,
  products,
  productVariants,
  storeCategories,
  stores,
  users,
} from "../db/schema/index.ts";
import {
  computeCommissionPiasters,
  computeDeliveryFees,
  computeEstimatedDeliveryMinutes,
  getVariantNetPrice,
  describeItemUnavailability,
  isCatalogItemAvailable,
  resolveCommissionBps,
  type ItemUnavailabilityReason,
} from "./pricing.service.ts";
import { computeStoreOpenMap } from "./store-hours.service.ts";
import { badRequest, notFound } from "../utils/errors.ts";

export async function getPlatformSettingsRow(executor: DbOrTx = db) {
  const [settings] = await executor.select().from(platformSettings).where(eq(platformSettings.id, 1));
  if (!settings) {
    throw new Error("Platform settings row (id=1) is missing; run db:seed");
  }
  return settings;
}

/**
 * Computes how much unpaid COD debt is free to be attached to a new checkout
 * (total user debt minus any debt already reserved on non-terminal parent orders).
 */
export async function getAvailableCustomerDebtPiasters(
  executor: DbOrTx,
  customerId: number,
  userUnpaidDebtPiasters: number,
): Promise<number> {
  if (userUnpaidDebtPiasters <= 0) {
    return 0;
  }
  const activeStatuses = [
    PARENT_ORDER_STATUSES.AWAITING_STORES,
    PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
    PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
    PARENT_ORDER_STATUSES.IN_PICKUP,
    PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
  ];
  const [row] = await executor
    .select({
      reserved: sql<number>`coalesce(sum(${parentOrders.appliedDebtPiasters}), 0)::int`,
    })
    .from(parentOrders)
    .where(and(eq(parentOrders.customerId, customerId), inArray(parentOrders.status, activeStatuses)));

  const reserved = row?.reserved ?? 0;
  return Math.max(0, userUnpaidDebtPiasters - reserved);
}

export interface StoreGroupPreview {
  storeId: number;
  storeName: string;
  categoryId: number;
  isCurrentlyOpen: boolean;
  hasUnavailableItems: boolean;
  subtotalPiasters: number;
  commissionPiasters: number;
  driverPayStorePiasters: number;
  items: Array<{
    cartItemId: number;
    productId: number;
    variantId: number;
    masterProductId: number | null;
    barcode: string | null;
    productName: string;
    variantLabel: string;
    variantCount: number;
    unitType: string;
    quantity: number;
    notes: string | null;
    unitPricePiasters: number;
    finalUnitPricePiasters: number;
    totalPricePiasters: number;
    commissionRateBps: number;
    commissionPiasters: number;
    isAvailable: boolean;
    unavailableReason: ItemUnavailabilityReason | null;
    unavailableMessage: string | null;
    imageUrl: string | null;
  }>;
}

export interface CartPreviewResult {
  cartId: number;
  stores: StoreGroupPreview[];
  hasUnavailableItems: boolean;
  stopsCount: number;
  subtotalPiasters: number;
  deliveryFeeBreakdown: {
    areaId: number | null;
    areaNameAr: string | null;
    zoneId: number | null;
    zoneNameAr: string | null;
    baseDeliveryFeePiasters: number;
    extraStopsFeePiasters: number;
    totalDeliveryFeePiasters: number;
  } | null;
  appliedDebtPiasters: number;
  totalCustomerDuePiasters: number;
  totalDriverPayStoresPiasters: number;
  totalPlatformCommissionPiasters: number;
  estimatedMinutes: number;
  minOrderCheck: { enabled: boolean; minAmountPiasters: number | null; satisfied: boolean };
  maxOrderCheck: { enabled: boolean; maxAmountPiasters: number | null; satisfied: boolean };
}

export async function getOrCreateCustomerCart(executor: DbOrTx, customerId: number) {
  let [cart] = await executor.select().from(carts).where(eq(carts.customerId, customerId));
  if (!cart) {
    const [created] = await executor.insert(carts).values({ customerId }).returning();
    cart = created;
  }
  return cart;
}

export async function buildCartPreview(
  executor: DbOrTx,
  customerId: number,
  addressId?: number,
): Promise<CartPreviewResult> {
  const settings = await getPlatformSettingsRow(executor);
  const [user] = await executor.select().from(users).where(eq(users.id, customerId));
  if (!user) {
    throw notFound("الحساب غير موجود");
  }

  const cart = await getOrCreateCustomerCart(executor, customerId);

  const rawItems = await executor
    .select({
      cartItem: cartItems,
      product: products,
      variant: productVariants,
      store: stores,
      category: storeCategories,
    })
    .from(cartItems)
    .innerJoin(products, eq(cartItems.productId, products.id))
    .innerJoin(productVariants, eq(cartItems.variantId, productVariants.id))
    .innerJoin(stores, eq(cartItems.storeId, stores.id))
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(eq(cartItems.cartId, cart.id));

  const now = new Date();
  const productIds = [...new Set(rawItems.map((r) => r.product.id))];

  const openMap = await computeStoreOpenMap(
    executor,
    rawItems.map((r) => r.store),
    now,
  );

  const [imagesRows, variantCountRows] =
    productIds.length > 0
      ? await Promise.all([
          executor
            .select()
            .from(productImages)
            .where(inArray(productImages.productId, productIds)),
          executor
            .select({
              productId: productVariants.productId,
              count: sql<number>`count(*)::int`,
            })
            .from(productVariants)
            .where(
              and(
                inArray(productVariants.productId, productIds),
                eq(productVariants.isArchived, false),
              ),
            )
            .groupBy(productVariants.productId),
        ])
      : [[], []];

  const variantCountByProduct = new Map<number, number>();
  for (const vc of variantCountRows) {
    variantCountByProduct.set(vc.productId, vc.count);
  }

  const firstImageByProduct = new Map<number, string>();
  for (const img of imagesRows.sort((a, b) => a.sortOrder - b.sortOrder)) {
    if (!firstImageByProduct.has(img.productId)) {
      firstImageByProduct.set(img.productId, img.imageUrl);
    }
  }

  const groupsMap = new Map<number, StoreGroupPreview>();

  for (const row of rawItems) {
    const storeOpen = openMap.get(row.store.id) ?? false;

    let group = groupsMap.get(row.store.id);
    if (!group) {
      group = {
        storeId: row.store.id,
        storeName: row.store.name,
        categoryId: row.store.categoryId,
        isCurrentlyOpen: storeOpen,
        hasUnavailableItems: false,
        subtotalPiasters: 0,
        commissionPiasters: 0,
        driverPayStorePiasters: 0,
        items: [],
      };
      groupsMap.set(row.store.id, group);
    }

    const finalUnit = getVariantNetPrice(row.variant, now);
    const totalPrice = finalUnit * row.cartItem.quantity;
    const rateBps = resolveCommissionBps(
      row.product.commissionBpsOverride,
      row.store.commissionBpsOverride,
      row.category.defaultCommissionBps,
      settings.fallbackCommissionBps,
    );
    const commission = computeCommissionPiasters(totalPrice, rateBps);
    const itemAvailable = isCatalogItemAvailable(row.product, row.variant);
    const unavailability = describeItemUnavailability(row.product, row.variant);
    if (unavailability) {
      group.hasUnavailableItems = true;
    }

    group.subtotalPiasters += totalPrice;
    group.commissionPiasters += commission;
    group.driverPayStorePiasters = group.subtotalPiasters - group.commissionPiasters;
    group.items.push({
      cartItemId: row.cartItem.id,
      productId: row.product.id,
      variantId: row.variant.id,
      masterProductId: row.product.masterProductId,
      barcode: row.product.barcode,
      productName: row.product.name,
      variantLabel: row.variant.label,
      variantCount: variantCountByProduct.get(row.product.id) ?? 1,
      unitType: row.variant.unitType,
      quantity: row.cartItem.quantity,
      notes: row.cartItem.notes,
      unitPricePiasters: row.variant.pricePiasters,
      finalUnitPricePiasters: finalUnit,
      totalPricePiasters: totalPrice,
      commissionRateBps: rateBps,
      commissionPiasters: commission,
      isAvailable: itemAvailable,
      unavailableReason: unavailability?.reason ?? null,
      unavailableMessage: unavailability?.message ?? null,
      imageUrl: firstImageByProduct.get(row.product.id) ?? null,
    });
  }

  const storeGroups = [...groupsMap.values()];
  const stopsCount = storeGroups.length;
  const subtotalPiasters = storeGroups.reduce((sum, g) => sum + g.subtotalPiasters, 0);
  const totalPlatformCommissionPiasters = storeGroups.reduce(
    (sum, g) => sum + g.commissionPiasters,
    0,
  );
  const totalDriverPayStoresPiasters = subtotalPiasters - totalPlatformCommissionPiasters;

  let deliveryFeeBreakdown: CartPreviewResult["deliveryFeeBreakdown"] = null;
  if (stopsCount > 0) {
    let targetAddress = undefined;
    if (addressId) {
      const [found] = await executor
        .select()
        .from(addresses)
        .where(and(eq(addresses.id, addressId), eq(addresses.userId, customerId)));
      if (!found) {
        throw badRequest("العنوان المحدد غير موجود", "ADDRESS_NOT_FOUND");
      }
      targetAddress = found;
    } else {
      const userAddresses = await executor
        .select()
        .from(addresses)
        .where(eq(addresses.userId, customerId));
      targetAddress = userAddresses.find((a) => a.isDefault) ?? userAddresses[0];
    }

    if (targetAddress) {
      const [areaRow] = await executor
        .select({ area: deliveryAreas, zone: deliveryZones })
        .from(deliveryAreas)
        .innerJoin(deliveryZones, eq(deliveryAreas.deliveryZoneId, deliveryZones.id))
        .where(eq(deliveryAreas.id, targetAddress.areaId));

      if (areaRow) {
        const extraFee =
          areaRow.zone.extraStoreFeePiastersOverride ?? settings.extraStoreFeePiasters;
        const fees = computeDeliveryFees(
          stopsCount,
          areaRow.zone.baseDeliveryFeePiasters,
          extraFee,
        );
        deliveryFeeBreakdown = {
          areaId: areaRow.area.id,
          areaNameAr: areaRow.area.nameAr,
          zoneId: areaRow.zone.id,
          zoneNameAr: areaRow.zone.nameAr,
          ...fees,
        };
      }
    }
  }

  const appliedDebtPiasters =
    stopsCount > 0
      ? await getAvailableCustomerDebtPiasters(executor, customerId, user.unpaidDebtPiasters)
      : 0;

  const totalDeliveryFee = deliveryFeeBreakdown?.totalDeliveryFeePiasters ?? 0;
  const totalCustomerDuePiasters = subtotalPiasters + totalDeliveryFee + appliedDebtPiasters;

  const minSatisfied =
    !settings.minOrderEnabled ||
    settings.minOrderAmountPiasters === null ||
    subtotalPiasters >= settings.minOrderAmountPiasters;
  const maxSatisfied =
    !settings.maxOrderEnabled ||
    settings.maxOrderAmountPiasters === null ||
    subtotalPiasters <= settings.maxOrderAmountPiasters;

  return {
    cartId: cart.id,
    stores: storeGroups,
    hasUnavailableItems: storeGroups.some((group) => group.hasUnavailableItems),
    stopsCount,
    subtotalPiasters,
    deliveryFeeBreakdown,
    appliedDebtPiasters,
    totalCustomerDuePiasters,
    totalDriverPayStoresPiasters,
    totalPlatformCommissionPiasters,
    estimatedMinutes: computeEstimatedDeliveryMinutes(
      stopsCount,
      settings.baseDeliveryMinutes,
      settings.extraStopDeliveryMinutes,
    ),
    minOrderCheck: {
      enabled: settings.minOrderEnabled,
      minAmountPiasters: settings.minOrderAmountPiasters,
      satisfied: minSatisfied,
    },
    maxOrderCheck: {
      enabled: settings.maxOrderEnabled,
      maxAmountPiasters: settings.maxOrderAmountPiasters,
      satisfied: maxSatisfied,
    },
  };
}
