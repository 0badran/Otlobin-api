import { and, asc, eq, inArray } from "drizzle-orm";
import {
  GOODS_TAKEN_STOP_STATUSES,
  LEDGER_ENTRY_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_CANCEL_REASONS,
  STOP_STATUSES,
  SUBSTITUTION_DECISION_STATUSES,
  SUBSTITUTION_PREFERENCES,
  USER_ROLES,
  type SubstitutionPreference,
} from "../../config/constants.ts";
import { db, type DbTransaction } from "../../db/index.ts";
import {
  addresses,
  cartItems,
  carts,
  deliveryAreas,
  deliveryZones,
  financialLedger,
  orderItemSubstitutions,
  orderItems,
  orderStatusHistory,
  orderStops,
  parentOrders,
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
  notifyStoreNewStop,
} from "../../services/notification.service.ts";
import {
  getCustomerDisplayStatus,
  getCustomerOrderOrThrow,
  isOrderSelfCancellable,
  isStopDropped,
  NON_CANCELLABLE_PARENT_STATUSES,
  revokePendingStopPickupOtps,
  syncParentOrderTotalsAndState,
} from "../../services/order-lifecycle.service.ts";
import { badRequest, conflict, forbidden, notFound } from "../../utils/errors.ts";
import { formatStopCode, generateOrderNumber } from "../../utils/order-code.ts";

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
      "This idempotency key was already used for a different order",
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
  substitutionPreference: SubstitutionPreference = SUBSTITUTION_PREFERENCES.ASK,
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
      if (!addrRow.address.phone) {
        throw badRequest(
          "A phone number is required on the delivery address",
          "ADDRESS_PHONE_REQUIRED",
        );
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
  const items =
    stopIds.length > 0
      ? await db.select().from(orderItems).where(inArray(orderItems.orderStopId, stopIds))
      : [];

  const pendingDecisions =
    stopIds.length > 0
      ? await db
          .select()
          .from(orderItemSubstitutions)
          .where(
            and(
              inArray(orderItemSubstitutions.orderStopId, stopIds),
              eq(orderItemSubstitutions.status, SUBSTITUTION_DECISION_STATUSES.PENDING),
            ),
          )
      : [];

  return {
    order: {
      ...customerOrderView(order),
      canSelfCancel: isOrderSelfCancellable(order),
    },
    /**
     * The only questions a shortage asks, one per item, each with two answers. They never hold the
     * order up, and they close themselves when the store hands the goods over.
     */
    pendingItemDecisions: pendingDecisions.map((row) => {
      const item = items.find((i) => i.id === row.orderItemId);
      return {
        substitutionId: row.id,
        orderStopId: row.orderStopId,
        orderItemId: row.orderItemId,
        itemName: item?.productNameSnapshot ?? "",
        substituteName: row.substituteNameSnapshot,
        substituteUnitPricePiasters: row.substituteUnitPricePiasters,
        originalUnitPricePiasters: row.originalUnitPricePiasters,
        expiresAt: row.expiresAt,
        options: ["substitute", "refund"],
      };
    }),
    stops: stopRows.map((s) => ({
      ...customerStopView(s.stop),
      storeName: s.storeName,
      categoryId: s.categoryId,
      canCancel:
        !(GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(s.stop.status) &&
        !isStopDropped(s.stop.status) &&
        !NON_CANCELLABLE_PARENT_STATUSES.has(order.status),
      items: items.filter((i) => i.orderStopId === s.stop.id).map(customerItemView),
    })),
  };
}

/**
 * A store that prepared its part of an order the customer then cancelled is still paid for what it
 * prepared, and the platform still earns its commission on that value. No driver reaches that store,
 * so the cash payout cannot happen at a pickup: the platform's debt to the store is recorded for an
 * admin to settle, and the commission is accrued like any other.
 */
async function recordPreparedStoreCancellation(
  tx: DbTransaction,
  params: { order: typeof parentOrders.$inferSelect; stop: typeof orderStops.$inferSelect; now: Date },
) {
  const { order, stop, now } = params;
  if (stop.subtotalPiasters <= 0) {
    return;
  }

  const entries: Array<typeof financialLedger.$inferInsert> = [];

  if (stop.commissionPiasters > 0) {
    entries.push({
      parentOrderId: order.id,
      orderStopId: stop.id,
      storeId: stop.storeId,
      accountScope: "platform",
      entryType: LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
      amountPiasters: stop.commissionPiasters,
      note: `Platform commission on stop ${stop.stopCode}, prepared then cancelled`,
    });
  }

  if (stop.driverPayStorePiasters > 0) {
    entries.push({
      parentOrderId: order.id,
      orderStopId: stop.id,
      storeId: stop.storeId,
      accountScope: "store",
      entryType: LEDGER_ENTRY_TYPES.STORE_PAYOUT_OWED,
      amountPiasters: stop.driverPayStorePiasters,
      note: `Store prepared stop ${stop.stopCode} and the order was cancelled; platform owes this`,
    });
  }

  if (entries.length > 0) {
    await tx.insert(financialLedger).values(entries);
  }

  await tx
    .update(orderStops)
    .set({ cancelReasonCode: STOP_CANCEL_REASONS.CUSTOMER, updatedAt: now })
    .where(eq(orderStops.id, stop.id));
}

/**
 * Cancels one store's part of an order. Allowed while that store still holds the goods: from the
 * first pickup the driver is carrying them and the part stands. The rest of the order carries on,
 * and the order itself only ends when this was the last part left.
 */
export async function cancelCustomerOrderStop(customerId: number, orderId: number, stopId: number) {
  const result = await db.transaction(async (tx) => {
    const order = await getCustomerOrderOrThrow(tx, customerId, orderId, { forUpdate: true });

    const [stop] = await tx
      .select()
      .from(orderStops)
      .where(and(eq(orderStops.id, stopId), eq(orderStops.parentOrderId, orderId)))
      .for("update");
    if (!stop) throw notFound("Order stop not found");
    // The stop's own cut-off answers first, so an order already on the road still says why.
    if ((GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(stop.status)) {
      throw conflict(
        "The driver already has this store's goods, so this part cannot be cancelled",
        "GOODS_ALREADY_PICKED_UP",
      );
    }
    if (NON_CANCELLABLE_PARENT_STATUSES.has(order.status)) {
      throw badRequest("Order cannot be changed in its current status", "CANNOT_CANCEL");
    }
    if (isStopDropped(stop.status)) {
      throw badRequest("This store is no longer part of the order", "STOP_ALREADY_DROPPED");
    }

    const now = new Date();
    await tx
      .update(orderStops)
      .set({
        status: STOP_STATUSES.CUSTOMER_CANCELLED,
        customerResolutionPending: false,
        cancelReason: "Cancelled by customer",
        updatedAt: now,
      })
      .where(eq(orderStops.id, stop.id));

    await recordPreparedStoreCancellation(tx, { order, stop, now });
    await revokePendingStopPickupOtps(tx, [stop.id], { now });

    // Any question still open on this store's items dies with the part it belonged to.
    await tx
      .update(orderItemSubstitutions)
      .set({
        status: SUBSTITUTION_DECISION_STATUSES.REFUNDED,
        resolvedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(orderItemSubstitutions.orderStopId, stop.id),
          eq(orderItemSubstitutions.status, SUBSTITUTION_DECISION_STATUSES.PENDING),
        ),
      );

    const sync = await syncParentOrderTotalsAndState(tx, orderId, {
      actorUserId: customerId,
      actorRole: USER_ROLES.CUSTOMER,
      note: `Customer cancelled the part of stop ${stop.stopCode}`,
      cancelReason: "Customer cancelled the last store on the order",
      now,
    });

    const [store] = await tx
      .select({ name: stores.name })
      .from(stores)
      .where(eq(stores.id, stop.storeId));

    return {
      order: sync.order,
      previousStatus: sync.previousStatus,
      newStatus: sync.newStatus,
      storeId: stop.storeId,
      storeName: store?.name ?? "",
      driverId: order.driverId,
    };
  });

  await emitAndPushToStore(result.storeId, "store:stop_cancelled", {
    parentOrderId: result.order.id,
    stopId,
  });
  if (result.driverId) {
    await emitAndPushToUser(result.driverId, "order:stop_cancelled", {
      parentOrderId: result.order.id,
      stopId,
    });
  }

  return {
    ...result.order,
    displayStatus: getCustomerDisplayStatus(result.order.status),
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
        "Only a delivered order can be confirmed as received",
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
    const liveStops = stops.filter((s) => !isStopDropped(s.status));
    const cancellableStopIds = liveStops.map((s) => s.id);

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

      // Stores that had already prepared their part are paid for it even though the customer
      // walked away; the ones that had not answered earn nothing.
      for (const stop of liveStops) {
        await recordPreparedStoreCancellation(tx, { order, stop, now });
      }

      await revokePendingStopPickupOtps(tx, cancellableStopIds, { now });

      await tx
        .update(orderItemSubstitutions)
        .set({
          status: SUBSTITUTION_DECISION_STATUSES.REFUNDED,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(orderItemSubstitutions.parentOrderId, orderId),
            eq(orderItemSubstitutions.status, SUBSTITUTION_DECISION_STATUSES.PENDING),
          ),
        );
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

  return {
    ...result.cancelledOrder,
    displayStatus: getCustomerDisplayStatus(result.cancelledOrder.status),
  };
}
