import { and, asc, eq, inArray } from "drizzle-orm";
import {
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  addresses,
  cartItems,
  deliveryAreas,
  deliveryZones,
  orderItems,
  orderStatusHistory,
  orderStops,
  parentOrders,
  stores,
  users,
} from "../../db/schema/index.ts";
import { buildCartPreview, getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import {
  emitAndPushToStore,
  emitAndPushToUser,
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
import { badRequest, forbidden } from "../../utils/errors.ts";
import { formatStopCode, generateOrderNumber } from "../../utils/order-code.ts";

export async function checkoutCustomerOrder(customerId: number, addressId: number) {
  const created = await db.transaction(async (tx) => {
    // Row lock prevents concurrent checkouts from booking the same unpaidDebtPiasters twice.
    const [lockedCustomer] = await tx
      .select()
      .from(users)
      .where(eq(users.id, customerId))
      .for("update");
    if (!lockedCustomer || lockedCustomer.isBanned) {
      throw forbidden("Account is banned or unavailable", "ACCOUNT_BANNED");
    }
    if (lockedCustomer.isCodBlocked) {
      throw forbidden("Cash on delivery is disabled for this account", "COD_BLOCKED");
    }

    const [addrRow] = await tx
      .select({ address: addresses, area: deliveryAreas, zone: deliveryZones })
      .from(addresses)
      .innerJoin(deliveryAreas, eq(addresses.areaId, deliveryAreas.id))
      .innerJoin(deliveryZones, eq(deliveryAreas.deliveryZoneId, deliveryZones.id))
      .where(and(eq(addresses.id, addressId), eq(addresses.userId, customerId)));

    if (!addrRow || !addrRow.area.isActive || !addrRow.zone.isActive) {
      throw badRequest("Invalid or inactive delivery address", "INVALID_ADDRESS");
    }

    const preview = await buildCartPreview(tx, customerId, addressId);
    if (preview.stores.length === 0) throw badRequest("Cart is empty", "EMPTY_CART");

    const settings = await getPlatformSettingsRow(tx);
    if (preview.stores.length > settings.maxStoresPerOrder) {
      throw badRequest(
        `Maximum ${settings.maxStoresPerOrder} stores allowed per order`,
        "MAX_STORES_EXCEEDED",
      );
    }

    for (const storeGroup of preview.stores) {
      if (!storeGroup.isCurrentlyOpen) {
        throw badRequest(`Store "${storeGroup.storeName}" is currently closed`, "STORE_CLOSED");
      }
      const unavailableItem = storeGroup.items.find((i) => !i.isAvailable);
      if (unavailableItem) {
        throw badRequest(
          `Product "${unavailableItem.productName}" is no longer available`,
          "PRODUCT_UNAVAILABLE",
        );
      }
    }

    if (!preview.minOrderCheck.satisfied) {
      throw badRequest(
        `Minimum order subtotal is ${Math.round((preview.minOrderCheck.minAmountPiasters ?? 0) / 100)} EGP`,
        "MIN_ORDER_NOT_MET",
      );
    }
    if (!preview.maxOrderCheck.satisfied) {
      throw badRequest(
        `Maximum order subtotal is ${Math.round((preview.maxOrderCheck.maxAmountPiasters ?? 0) / 100)} EGP`,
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
          lat: addrRow.address.lat,
          lng: addrRow.address.lng,
        },
        status: PARENT_ORDER_STATUSES.AWAITING_STORES,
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
    order: {
      ...created.parentOrder,
      displayStatus: getCustomerDisplayStatus(created.parentOrder.status),
    },
    stops: created.stops,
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
  const items =
    stopIds.length > 0
      ? await db.select().from(orderItems).where(inArray(orderItems.orderStopId, stopIds))
      : [];

  const pendingActionStops = stopRows.filter((s) => s.stop.customerResolutionPending);

  return {
    order: {
      ...order,
      displayStatus: getCustomerDisplayStatus(order.status),
      canSelfCancel: isOrderSelfCancellable(order),
    },
    customerActionPrompt:
      order.status === PARENT_ORDER_STATUSES.AWAITING_CUSTOMER_ACTION
        ? {
            expiresAt: order.customerDecisionExpiresAt,
            autoResolutionMode: order.autoResolutionMode,
            options: ["continue", "replace_store", "cancel"],
            affectedStopIds: pendingActionStops.map((s) => s.stop.id),
          }
        : null,
    stops: stopRows.map((s) => ({
      ...s.stop,
      storeName: s.storeName,
      categoryId: s.categoryId,
      items: items.filter((i) => i.orderStopId === s.stop.id),
    })),
  };
}

export async function cancelCustomerOrder(customerId: number, orderId: number, reason: string) {
  const result = await db.transaction(async (tx) => {
    const order = await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    if (order.selfCancelLockedAt !== null) {
      throw forbidden(
        "Direct cancellation is locked after the first store pickup verification",
        "SELF_CANCEL_LOCKED",
      );
    }

    if (NON_CANCELLABLE_PARENT_STATUSES.has(order.status)) {
      throw badRequest("Order cannot be cancelled in its current status", "CANNOT_CANCEL");
    }

    const now = new Date();
    const stops = await tx.select().from(orderStops).where(eq(orderStops.parentOrderId, orderId));
    const cancellableStopIds = stops.filter((s) => !isStopDropped(s.status)).map((s) => s.id);

    if (cancellableStopIds.length > 0) {
      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.CUSTOMER_CANCELLED,
          customerResolutionPending: false,
          cancelReason: reason,
          updatedAt: now,
        })
        .where(inArray(orderStops.id, cancellableStopIds));

      await revokePendingStopPickupOtps(tx, cancellableStopIds, { now });
    }

    const [cancelledOrder] = await tx
      .update(parentOrders)
      .set({
        status: PARENT_ORDER_STATUSES.CANCELLED,
        customerDecisionExpiresAt: null,
        autoResolutionMode: null,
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

  return {
    ...result.cancelledOrder,
    displayStatus: getCustomerDisplayStatus(result.cancelledOrder.status),
  };
}
