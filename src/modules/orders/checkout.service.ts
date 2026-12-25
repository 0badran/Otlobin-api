import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  PARENT_ORDER_STATUSES,
  STOP_CANCEL_REASONS,
  STOP_STATUSES,
  SUBSTITUTION_PREFERENCES,
  USER_ROLES,
  type SubstitutionPreference,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  addresses,
  cartItems,
  carts,
  deliveryAreas,
  deliveryZones,
  orderItems,
  orderStatusHistory,
  orderStops,
  parentOrders,
  productVariants,
  stores,
  users,
} from "../../db/schema/index.ts";
import { buildCartPreview, getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import {
  customerItemView,
  customerOrderView,
  customerStopView,
} from "../../services/customer-view.service.ts";
import {
  emitAndPushToStore,
  emitAndPushToUser,
  notifyCustomerOrderCancelled,
  notifyStoreNewStop,
} from "../../services/notification.service.ts";
import {
  getCustomerDisplayStatus,
  getCustomerOrderOrThrow,
  isOrderSelfCancellable,
  isStopDropped,
  NON_CANCELLABLE_PARENT_STATUSES,
  revokePendingStopPickupOtps,
} from "../../services/order-lifecycle.service.ts";
import { badRequest, conflict, forbidden } from "../../utils/errors.ts";
import { formatStopCode, generateOrderNumber } from "../../utils/order-code.ts";
import { isTerminalTrackingStatus } from "./order-tracking.service.ts";

export interface CheckoutResult {
  order: ReturnType<typeof customerOrderView>;
  stops: ReturnType<typeof customerStopView>[];
  /** True when this answer is the order an earlier call with the same idempotency key created. */
  replayed: boolean;
}

/** The cart as the retry check compares it: one line per variant, in a stable order. */
async function currentCartLines(customerId: number) {
  const [cart] = await db.select().from(carts).where(eq(carts.customerId, customerId));
  if (!cart) {
    return [];
  }
  const rows = await db
    .select({
      variantId: cartItems.variantId,
      quantity: cartItems.quantity,
      notes: cartItems.notes,
    })
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id));
  return rows.sort((a, b) => a.variantId - b.variantId);
}

/**
 * A checkout retry: the app sends the same key again because it never saw the first answer. The order
 * that key already created is returned, and nothing is created twice.
 *
 * The same key with something else is a different order and is refused. A retry arrives with an empty
 * cart, because the first call consumed it, and an empty cart cannot express a different intent, so it
 * replays; a cart that still has lines has to be the cart the order was placed with.
 */
async function replayIdempotentCheckout(
  customerId: number,
  idempotencyKey: string,
  addressId: number,
  substitutionPreference: SubstitutionPreference,
): Promise<CheckoutResult | null> {
  const [order] = await db
    .select()
    .from(parentOrders)
    .where(
      and(eq(parentOrders.customerId, customerId), eq(parentOrders.idempotencyKey, idempotencyKey)),
    );
  if (!order) {
    return null;
  }

  const payload = order.idempotencyPayload;
  const sameRequest =
    payload !== null &&
    payload.addressId === addressId &&
    payload.substitutionPreference === substitutionPreference;
  const cartLines = await currentCartLines(customerId);
  const sameCart =
    payload !== null && JSON.stringify(cartLines) === JSON.stringify(payload.items);

  if (!sameRequest || (cartLines.length > 0 && !sameCart)) {
    throw conflict(
      "تم استخدام مفتاح منع التكرار هذا لطلب مختلف بالفعل",
      "IDEMPOTENCY_KEY_REUSED",
    );
  }

  const stops = await db
    .select()
    .from(orderStops)
    .where(eq(orderStops.parentOrderId, order.id))
    .orderBy(asc(orderStops.sequenceOrder));

  return {
    order: customerOrderView(order),
    stops: stops.map(customerStopView),
    replayed: true,
  };
}

function isIdempotencyConflict(error: unknown): boolean {
  const candidate = error as { code?: string; constraint?: string };
  return (
    candidate?.code === "23505" &&
    (candidate.constraint ?? "").includes("parent_orders_customer_idempotency_idx")
  );
}

export async function checkoutCustomerOrder(
  customerId: number,
  addressId: number,
  substitutionPreference: SubstitutionPreference = SUBSTITUTION_PREFERENCES.REFUND,
  idempotencyKey?: string,
): Promise<CheckoutResult> {
  if (idempotencyKey) {
    const replay = await replayIdempotentCheckout(
      customerId,
      idempotencyKey,
      addressId,
      substitutionPreference,
    );
    if (replay) {
      return replay;
    }
  }

  let created: {
    parentOrder: typeof parentOrders.$inferSelect;
    stops: (typeof orderStops.$inferSelect)[];
  };
  try {
    created = await db.transaction(async (tx) => {
      // Row lock prevents concurrent checkouts from booking the same unpaidDebtPiasters twice.
      const [lockedCustomer] = await tx
        .select()
        .from(users)
        .where(eq(users.id, customerId))
        .for("update");
      if (!lockedCustomer || lockedCustomer.isBanned) {
        throw forbidden("تم إيقاف هذا الحساب أو لم يعد متاحاً", "ACCOUNT_BANNED");
      }
      if (lockedCustomer.isCodBlocked) {
        throw forbidden("الدفع عند الاستلام غير متاح لهذا الحساب", "COD_BLOCKED");
      }

      const [addrRow] = await tx
        .select({ address: addresses, area: deliveryAreas, zone: deliveryZones })
        .from(addresses)
        .innerJoin(deliveryAreas, eq(addresses.areaId, deliveryAreas.id))
        .innerJoin(deliveryZones, eq(deliveryAreas.deliveryZoneId, deliveryZones.id))
        .where(and(eq(addresses.id, addressId), eq(addresses.userId, customerId)));

      if (!addrRow || !addrRow.area.isActive || !addrRow.zone.isActive) {
        throw badRequest("عنوان التوصيل غير صالح أو خارج نطاق التغطية", "INVALID_ADDRESS");
      }
      if (!addrRow.address.phone) {
        throw badRequest(
          "يرجى إضافة رقم هاتف على عنوان التوصيل",
          "ADDRESS_PHONE_REQUIRED",
        );
      }

      const preview = await buildCartPreview(tx, customerId, addressId);
      if (preview.stores.length === 0) throw badRequest("السلة فارغة", "EMPTY_CART");

      const settings = await getPlatformSettingsRow(tx);
      if (preview.stores.length > settings.maxStoresPerOrder) {
        throw badRequest(
          `لا يمكن الطلب من أكثر من ${settings.maxStoresPerOrder} متاجر في طلب واحد`,
          "MAX_STORES_EXCEEDED",
        );
      }

      for (const storeGroup of preview.stores) {
        if (!storeGroup.isCurrentlyOpen) {
          throw badRequest(`المتجر "${storeGroup.storeName}" مغلق حالياً`, "STORE_CLOSED");
        }
        const unavailableItem = storeGroup.items.find((i) => !i.isAvailable);
        if (unavailableItem) {
          throw badRequest(
            `المنتج "${unavailableItem.productName}" لم يعد متوفراً`,
            "PRODUCT_UNAVAILABLE",
          );
        }
      }

      if (!preview.minOrderCheck.satisfied) {
        throw badRequest(
          `الحد الأدنى لقيمة الطلب هو ${Math.round((preview.minOrderCheck.minAmountPiasters ?? 0) / 100)} جنيه`,
          "MIN_ORDER_NOT_MET",
        );
      }
      if (!preview.maxOrderCheck.satisfied) {
        throw badRequest(
          `الحد الأقصى لقيمة الطلب هو ${Math.round((preview.maxOrderCheck.maxAmountPiasters ?? 0) / 100)} جنيه`,
          "MAX_ORDER_EXCEEDED",
        );
      }

      const now = new Date();
      const slaDeadline = new Date(now.getTime() + settings.storeSlaMinutes * 60 * 1000);
      const orderNumber = generateOrderNumber();

      const [parentOrder] = await tx
        .insert(parentOrders)
        .values({
          orderNumber,
          customerId,
          deliveryZoneId: addrRow.zone.id,
          deliveryAreaId: addrRow.area.id,
          addressSnapshot: {
            areaId: addrRow.area.id,
            areaNameAr: addrRow.area.nameAr,
            zoneId: addrRow.zone.id,
            zoneNameAr: addrRow.zone.nameAr,
            label: addrRow.address.label,
            street: addrRow.address.street,
            building: addrRow.address.building,
            floor: addrRow.address.floor,
            apartment: addrRow.address.apartment,
            landmark: addrRow.address.landmark,
            phone: addrRow.address.phone,
            secondaryPhone: addrRow.address.secondaryPhone,
            lat: addrRow.address.lat,
            lng: addrRow.address.lng,
          },
          status: PARENT_ORDER_STATUSES.AWAITING_STORES,
          substitutionPreference,
          stopsCount: preview.stopsCount,
          originalSubtotalPiasters: preview.subtotalPiasters,
          subtotalPiasters: preview.subtotalPiasters,
          baseDeliveryFeePiasters: preview.deliveryFeeBreakdown!.baseDeliveryFeePiasters,
          extraStopsFeePiasters: preview.deliveryFeeBreakdown!.extraStopsFeePiasters,
          appliedDebtPiasters: preview.appliedDebtPiasters,
          totalCustomerDuePiasters: preview.totalCustomerDuePiasters,
          totalDriverPayStoresPiasters: preview.totalDriverPayStoresPiasters,
          totalPlatformCommissionPiasters: preview.totalPlatformCommissionPiasters,
          estimatedDeliveryAt: new Date(now.getTime() + preview.estimatedMinutes * 60 * 1000),
          idempotencyKey: idempotencyKey ?? null,
          idempotencyPayload: idempotencyKey
            ? {
                addressId,
                substitutionPreference,
                items: preview.stores
                  .flatMap((group) =>
                    group.items.map((item) => ({
                      variantId: item.variantId,
                      quantity: item.quantity,
                      notes: item.notes,
                    })),
                  )
                  .sort((a, b) => a.variantId - b.variantId),
              }
            : null,
        })
        .returning();

      const createdStops = [];
      for (let idx = 0; idx < preview.stores.length; idx++) {
        const group = preview.stores[idx];
        const [stop] = await tx
          .insert(orderStops)
          .values({
            parentOrderId: parentOrder.id,
            storeId: group.storeId,
            stopCode: formatStopCode(orderNumber, idx + 1),
            sequenceOrder: idx + 1,
            status: STOP_STATUSES.AWAITING_STORE,
            customerResolutionPending: false,
            originalSubtotalPiasters: group.subtotalPiasters,
            subtotalPiasters: group.subtotalPiasters,
            commissionPiasters: group.commissionPiasters,
            driverPayStorePiasters: group.driverPayStorePiasters,
            slaDeadlineAt: slaDeadline,
          })
          .returning();

        await tx.insert(orderItems).values(
          group.items.map((item) => ({
            orderStopId: stop.id,
            productId: item.productId,
            variantId: item.variantId,
            masterProductIdSnapshot: item.masterProductId,
            barcodeSnapshot: item.barcode,
            productNameSnapshot: item.productName,
            variantLabelSnapshot: item.variantLabel,
            unitTypeSnapshot: item.unitType,
            quantity: item.quantity,
            notes: item.notes,
            unitPricePiasters: item.unitPricePiasters,
            finalUnitPricePiasters: item.finalUnitPricePiasters,
            totalPricePiasters: item.totalPricePiasters,
            commissionRateBpsSnapshot: item.commissionRateBps,
            commissionPiasters: item.commissionPiasters,
          })),
        );

        createdStops.push(stop);
      }

      await tx.insert(orderStatusHistory).values({
        parentOrderId: parentOrder.id,
        actorUserId: customerId,
        actorRole: USER_ROLES.CUSTOMER,
        fromStatus: null,
        toStatus: PARENT_ORDER_STATUSES.AWAITING_STORES,
        note: "Order placed; awaiting store confirmations",
    });

    await tx.delete(cartItems).where(eq(cartItems.cartId, preview.cartId));
    return { parentOrder, stops: createdStops };
    });
  } catch (error) {
    // Two requests with one key can pass the lookup together. The index lets exactly one order in;
    // the loser reads the winner's order and answers with it, which is what a retry wants.
    if (idempotencyKey && isIdempotencyConflict(error)) {
      const replay = await replayIdempotentCheckout(
        customerId,
        idempotencyKey,
        addressId,
        substitutionPreference,
      );
      if (replay) {
        return replay;
      }
    }
    throw error;
  }

  for (const stop of created.stops) {
    await notifyStoreNewStop(stop.storeId, {
      parentOrderId: created.parentOrder.id,
      orderNumber: created.parentOrder.orderNumber,
      stopId: stop.id,
      stopCode: stop.stopCode,
      slaDeadlineAt: stop.slaDeadlineAt,
    });
  }

  return {
    order: customerOrderView(created.parentOrder),
    stops: created.stops.map(customerStopView),
    replayed: false,
  };
}

export async function getCustomerOrderDetail(customerId: number, orderId: number) {
  const order = await getCustomerOrderOrThrow(db, customerId, orderId);

  const stopRows = await db
    .select({ stop: orderStops, storeName: stores.name, categoryId: stores.categoryId })
    .from(orderStops)
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .where(eq(orderStops.parentOrderId, order.id))
    .orderBy(asc(orderStops.sequenceOrder));

  const stopIds = stopRows.map((s) => s.stop.id);
  const [items, driverRow] = await Promise.all([
    stopIds.length > 0
      ? db.select().from(orderItems).where(inArray(orderItems.orderStopId, stopIds))
      : Promise.resolve([]),
    order.driverId !== null
      ? db
          .select({ name: users.name, phone: users.phone })
          .from(users)
          .where(eq(users.id, order.driverId))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  const orderProductIds = [
    ...new Set(items.map((i) => i.productId).filter((id): id is number => id !== null)),
  ];
  const variantCountRows =
    orderProductIds.length > 0
      ? await db
          .select({
            productId: productVariants.productId,
            count: sql<number>`count(*)::int`,
          })
          .from(productVariants)
          .where(
            and(
              inArray(productVariants.productId, orderProductIds),
              eq(productVariants.isArchived, false),
            ),
          )
          .groupBy(productVariants.productId)
      : [];

  const variantCountByProduct = new Map<number, number>();
  for (const vc of variantCountRows) {
    variantCountByProduct.set(vc.productId, vc.count);
  }

  const terminal = isTerminalTrackingStatus(order.status);

  return {
    order: {
      ...customerOrderView(order),
      canSelfCancel: isOrderSelfCancellable(
        order,
        stopRows.map((s) => s.stop),
      ),
    },
    driver: driverRow
      ? {
          name: driverRow.name,
          phone: terminal ? null : (driverRow.phone ?? null),
        }
      : null,
    stops: stopRows.map((s) => ({
      ...customerStopView(s.stop),
      storeName: s.storeName,
      categoryId: s.categoryId,
      items: items
        .filter((i) => i.orderStopId === s.stop.id)
        .map((i) =>
          customerItemView(i, i.productId !== null ? (variantCountByProduct.get(i.productId) ?? null) : null),
        ),
    })),
  };
}

/**
 * The customer saying the order reached him. It writes one stamp and nothing else: the commission and
 * the store payouts were settled at delivery, so no balance moves here, and nothing else in the code
 * reads this stamp. The delivery the driver records stays the authoritative one, so confirming is
 * optional and is no condition for rating or for any later step.
 *
 * A repeat answers the same order with the stamp it already carries, so a retry changes nothing. Only
 * a delivered order can be confirmed; anything else says which state it is in.
 */
export async function confirmCustomerReceipt(customerId: number, orderId: number) {
  return db.transaction(async (tx) => {
    const order = await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    if (order.status !== PARENT_ORDER_STATUSES.DELIVERED) {
      throw badRequest(
        "يمكن تأكيد الاستلام للطلبات التي تم توصيلها فقط",
        "ORDER_NOT_DELIVERED",
      );
    }

    if (order.customerConfirmedAt !== null) {
      return order;
    }

    const now = new Date();
    const [updated] = await tx
      .update(parentOrders)
      .set({ customerConfirmedAt: now, updatedAt: now })
      .where(eq(parentOrders.id, orderId))
      .returning();
    return updated;
  });
}

export async function cancelCustomerOrder(customerId: number, orderId: number, reason: string) {
  const result = await db.transaction(async (tx) => {
    const order = await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    if (NON_CANCELLABLE_PARENT_STATUSES.has(order.status)) {
      throw badRequest("لا يمكن إلغاء الطلب في حالته الحالية", "CANNOT_CANCEL");
    }

    const stops = await tx.select().from(orderStops).where(eq(orderStops.parentOrderId, orderId));

    if (!isOrderSelfCancellable(order, stops)) {
      throw forbidden(
        "لا يمكن إلغاء الطلب بعد تأكيد المتجر وبداية التجهيز",
        "SELF_CANCEL_LOCKED",
      );
    }

    const now = new Date();
    const liveStops = stops.filter((s) => !isStopDropped(s.status));
    const cancellableStopIds = liveStops.map((s) => s.id);

    if (cancellableStopIds.length > 0) {
      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.CUSTOMER_CANCELLED,
          customerResolutionPending: false,
          cancelReason: reason,
          cancelReasonCode: STOP_CANCEL_REASONS.CUSTOMER,
          updatedAt: now,
        })
        .where(inArray(orderStops.id, cancellableStopIds));

      await revokePendingStopPickupOtps(tx, cancellableStopIds, { now });
    }

    const [cancelledOrder] = await tx
      .update(parentOrders)
      .set({
        status: PARENT_ORDER_STATUSES.CANCELLED,
        cancelledAt: now,
        cancelReason: reason,
        updatedAt: now,
      })
      .where(eq(parentOrders.id, orderId))
      .returning();

    await tx.insert(orderStatusHistory).values({
      parentOrderId: orderId,
      actorUserId: customerId,
      actorRole: USER_ROLES.CUSTOMER,
      fromStatus: order.status,
      toStatus: PARENT_ORDER_STATUSES.CANCELLED,
      note: reason,
    });

    return { cancelledOrder, stops };
  });

  for (const s of result.stops) {
    await emitAndPushToStore(s.storeId, "store:stop_cancelled", {
      parentOrderId: orderId,
      stopId: s.id,
    });
  }
  if (result.cancelledOrder.driverId) {
    await emitAndPushToUser(
      result.cancelledOrder.driverId,
      "order:cancelled",
      { parentOrderId: orderId },
      { title: "Otlob In", body: `تم إلغاء الطلب ${result.cancelledOrder.orderNumber} من العميل` },
    );
  }
  await notifyCustomerOrderCancelled({
    customerId: result.cancelledOrder.customerId,
    parentOrderId: orderId,
    orderNumber: result.cancelledOrder.orderNumber,
    status: result.cancelledOrder.status,
    cancelReason: result.cancelledOrder.cancelReason,
  });

  return {
    ...result.cancelledOrder,
    displayStatus: getCustomerDisplayStatus(result.cancelledOrder.status),
  };
}
