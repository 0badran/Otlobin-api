import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  DELIVERY_FAILURE_REASONS,
  LEDGER_ENTRY_TYPES,
  OTP_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  driverProfiles,
  financialLedger,
  orderOtps,
  orderStatusHistory,
  orderStops,
  parentOrders,
  stores,
  users,
} from "../../db/schema/index.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { haversineDistanceMeters } from "../../services/geo.service.ts";
import {
  emitAndPushToAdmins,
  emitAndPushToStore,
  emitAndPushToUser,
} from "../../services/notification.service.ts";
import { generateNumericOtp, hashOtp } from "../../services/otp.service.ts";
import { getOrderDeliveryFeeTotal } from "../../services/pricing.service.ts";
import { decryptStopOtp, encryptStopOtp } from "../../services/token.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";

export async function acceptReadyOrder(driverId: number, parentOrderId: number) {
  const accepted = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, parentOrderId))
      .for("update");
    if (!order) throw notFound("Order not found");
    if (order.status !== PARENT_ORDER_STATUSES.READY_FOR_DRIVER || order.driverId !== null) {
      throw conflict("Order has already been accepted by another driver", "ORDER_ALREADY_ASSIGNED");
    }

    const now = new Date();
    const [updated] = await tx
      .update(parentOrders)
      .set({ driverId, status: PARENT_ORDER_STATUSES.DRIVER_ASSIGNED, updatedAt: now })
      .where(eq(parentOrders.id, parentOrderId))
      .returning();

    await tx.insert(orderStatusHistory).values({
      parentOrderId,
      actorUserId: driverId,
      actorRole: USER_ROLES.DRIVER,
      fromStatus: order.status,
      toStatus: PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
      note: "Driver accepted order",
    });

    const stops = await tx
      .select()
      .from(orderStops)
      .where(and(eq(orderStops.parentOrderId, parentOrderId), eq(orderStops.status, STOP_STATUSES.ACCEPTED)));

    return { order: updated, stops };
  });

  for (const s of accepted.stops) {
    await emitAndPushToStore(s.storeId, "store:driver_assigned", {
      parentOrderId,
      stopId: s.id,
      driverId,
    });
  }
  await emitAndPushToUser(accepted.order.customerId, "order:driver_assigned", {
    parentOrderId,
    driverId,
  });

  return accepted.order;
}

export async function arriveAtStop(driverId: number, stopId: number, lat: number, lng: number) {
  const result = await db.transaction(async (tx) => {
    const settings = await getPlatformSettingsRow(tx);
    const [stop] = await tx.select().from(orderStops).where(eq(orderStops.id, stopId)).for("update");
    if (!stop) throw notFound("Order stop not found");

    const [parent] = await tx.select().from(parentOrders).where(eq(parentOrders.id, stop.parentOrderId));
    if (!parent || parent.driverId !== driverId) {
      throw notFound("Assigned stop not found for this driver");
    }
    if (stop.status !== STOP_STATUSES.ACCEPTED && stop.status !== STOP_STATUSES.DRIVER_ARRIVED) {
      throw badRequest("Stop is not ready for driver arrival", "INVALID_STOP_STATE");
    }

    const [store] = await tx.select().from(stores).where(eq(stores.id, stop.storeId));
    const distanceMeters = haversineDistanceMeters(lat, lng, store.lat, store.lng);
    if (distanceMeters > settings.geofenceHardMeters) {
      throw badRequest(
        `You are ${distanceMeters}m away from the store (max ${settings.geofenceHardMeters}m)`,
        "OUT_OF_GEOFENCE_HARD",
      );
    }

    const isOutOfGeofence = distanceMeters > settings.geofenceSoftMeters;
    const now = new Date();

    await tx
      .update(driverProfiles)
      .set({ currentLat: lat, currentLng: lng, lastLocationAt: now })
      .where(eq(driverProfiles.userId, driverId));

    await tx
      .update(orderStops)
      .set({
        status: STOP_STATUSES.DRIVER_ARRIVED,
        driverArrivedAt: stop.driverArrivedAt ?? now,
        isOutOfGeofence: stop.isOutOfGeofence || isOutOfGeofence,
        arrivalDistanceMeters: distanceMeters,
        updatedAt: now,
      })
      .where(eq(orderStops.id, stopId));

    const [existingOtp] = await tx
      .select()
      .from(orderOtps)
      .where(
        and(
          eq(orderOtps.orderStopId, stopId),
          eq(orderOtps.driverId, driverId),
          eq(orderOtps.otpType, OTP_TYPES.PICKUP),
          isNull(orderOtps.verifiedAt),
          isNull(orderOtps.revokedAt),
        ),
      )
      .orderBy(desc(orderOtps.id))
      .limit(1);

    let plainCode: string;
    if (existingOtp && existingOtp.expiresAt.getTime() > now.getTime()) {
      plainCode = decryptStopOtp(existingOtp.codeEncrypted);
    } else {
      plainCode = generateNumericOtp(4);
      await tx.insert(orderOtps).values({
        orderStopId: stopId,
        driverId,
        otpType: OTP_TYPES.PICKUP,
        codeHash: hashOtp(plainCode, `${stopId}:${OTP_TYPES.PICKUP}`),
        codeEncrypted: encryptStopOtp(plainCode),
        expiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
      });
    }

    return {
      stopId,
      stopCode: stop.stopCode,
      storeName: store.name,
      driverPayStorePiasters: stop.driverPayStorePiasters,
      pickupCode: plainCode,
      distanceMeters,
      isOutOfGeofence,
      parentOrderId: parent.id,
      storeId: store.id,
    };
  });

  if (result.isOutOfGeofence) {
    await emitAndPushToAdmins(
      "admin:geofence_soft_warning",
      {
        parentOrderId: result.parentOrderId,
        stopId: result.stopId,
        driverId,
        distanceMeters: result.distanceMeters,
      },
      {
        title: "Otlob In - تنبيه موقع وصول سائق",
        body: `السائق أكد الوصول للمحطة ${result.stopCode} من مسافة ${result.distanceMeters} متر`,
      },
    );
  }

  await emitAndPushToStore(result.storeId, "store:driver_arrived", {
    stopId: result.stopId,
    stopCode: result.stopCode,
  });

  return result;
}

export async function completeOrderDelivery(driverId: number, parentOrderId: number) {
  const deliveredOrder = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(and(eq(parentOrders.id, parentOrderId), eq(parentOrders.driverId, driverId)))
      .for("update");
    if (!order) throw notFound("Assigned order not found");
    if (order.status !== PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY) {
      throw badRequest("Order is not out for delivery yet", "INVALID_ORDER_STATE");
    }

    const [customer] = await tx.select().from(users).where(eq(users.id, order.customerId)).for("update");
    const now = new Date();
    const [updated] = await tx
      .update(parentOrders)
      .set({ status: PARENT_ORDER_STATUSES.DELIVERED, deliveredAt: now, updatedAt: now })
      .where(eq(parentOrders.id, parentOrderId))
      .returning();

    const deliveryFeeTotal = getOrderDeliveryFeeTotal(order);
    const [driverRow] = await tx
      .select({ shippingCompanyId: users.shippingCompanyId })
      .from(users)
      .where(eq(users.id, driverId));
    const shippingCompanyId = driverRow?.shippingCompanyId ?? null;
    const ledgerEntries: Array<typeof financialLedger.$inferInsert> = [
      {
        parentOrderId,
        driverId,
        customerId: order.customerId,
        accountScope: "driver",
        entryType: LEDGER_ENTRY_TYPES.CUSTOMER_COLLECT_CASH,
        amountPiasters: order.totalCustomerDuePiasters,
        note: `Driver collected cash for ${order.orderNumber}`,
      },
      {
        parentOrderId,
        driverId,
        shippingCompanyId,
        accountScope: "platform",
        entryType: LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
        amountPiasters: order.totalPlatformCommissionPiasters,
        note: `Platform commission for ${order.orderNumber}`,
      },
      {
        parentOrderId,
        driverId,
        shippingCompanyId,
        accountScope: "shipping",
        entryType: LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED,
        amountPiasters: deliveryFeeTotal,
        note: `Shipping company delivery fee for ${order.orderNumber}`,
      },
    ];

    if (order.appliedDebtPiasters > 0 && customer) {
      const settledDebt = Math.min(order.appliedDebtPiasters, customer.unpaidDebtPiasters);
      if (settledDebt > 0) {
        await tx
          .update(users)
          .set({ unpaidDebtPiasters: customer.unpaidDebtPiasters - settledDebt, updatedAt: now })
          .where(eq(users.id, customer.id));

        ledgerEntries.push({
          parentOrderId,
          driverId,
          customerId: customer.id,
          // Attributed like the commission: the cash the driver collected sits with his company, so
          // the company is the one that hands this over in its claim.
          shippingCompanyId,
          accountScope: "shipping",
          entryType: LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED,
          amountPiasters: settledDebt,
          note: `Settled prior delivery debt on ${order.orderNumber}`,
        });
      }
    }

    await tx.insert(financialLedger).values(ledgerEntries);
    await tx.insert(orderStatusHistory).values({
      parentOrderId,
      actorUserId: driverId,
      actorRole: USER_ROLES.DRIVER,
      fromStatus: order.status,
      toStatus: PARENT_ORDER_STATUSES.DELIVERED,
      note: "Delivered and cash collected",
    });

    return updated;
  });

  await emitAndPushToUser(
    deliveredOrder.customerId,
    "order:delivered",
    { parentOrderId, orderNumber: deliveredOrder.orderNumber },
    { title: "Otlob In - تم التسليم", body: `تم تسليم طلبك ${deliveredOrder.orderNumber} بنجاح` },
  );

  return deliveredOrder;
}

export async function failOrderDelivery(
  driverId: number,
  parentOrderId: number,
  input: { reason: string; deliveryFeePaidByCustomer: boolean; note?: string },
) {
  const result = await db.transaction(async (tx) => {
    const settings = await getPlatformSettingsRow(tx);
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(and(eq(parentOrders.id, parentOrderId), eq(parentOrders.driverId, driverId)))
      .for("update");
    if (!order) throw notFound("Assigned order not found");
    if (order.status !== PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY) {
      throw badRequest("Order is not out for delivery", "INVALID_ORDER_STATE");
    }

    const now = new Date();
    const [updatedOrder] = await tx
      .update(parentOrders)
      .set({ status: PARENT_ORDER_STATUSES.RETURNING, updatedAt: now })
      .where(eq(parentOrders.id, parentOrderId))
      .returning();

    const pickedUpStops = await tx
      .select()
      .from(orderStops)
      .where(and(eq(orderStops.parentOrderId, parentOrderId), eq(orderStops.status, STOP_STATUSES.PICKED_UP)));

    const returnOtps: Array<{ stopId: number; storeId: number; stopCode: string; returnCode: string }> = [];
    for (const stop of pickedUpStops) {
      await tx
        .update(orderStops)
        .set({
          status: STOP_STATUSES.RETURNING,
          cancelReason: input.reason,
          updatedAt: now,
        })
        .where(eq(orderStops.id, stop.id));

      const code = generateNumericOtp(4);
      await tx.insert(orderOtps).values({
        orderStopId: stop.id,
        driverId,
        otpType: OTP_TYPES.RETURN,
        codeHash: hashOtp(code, `${stop.id}:${OTP_TYPES.RETURN}`),
        codeEncrypted: encryptStopOtp(code),
        expiresAt: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      });
      returnOtps.push({ stopId: stop.id, storeId: stop.storeId, stopCode: stop.stopCode, returnCode: code });
    }

    const [driverRow] = await tx
      .select({ shippingCompanyId: users.shippingCompanyId })
      .from(users)
      .where(eq(users.id, driverId));
    const shippingCompanyId = driverRow?.shippingCompanyId ?? null;

    let customerAutoBanned = false;
    let addedDebtPiasters = 0;
    const isCustomerFault =
      input.reason === DELIVERY_FAILURE_REASONS.CUSTOMER_REFUSED ||
      input.reason === DELIVERY_FAILURE_REASONS.CUSTOMER_NO_ANSWER;

    if (isCustomerFault) {
      const [customer] = await tx.select().from(users).where(eq(users.id, order.customerId)).for("update");
      if (customer) {
        const deliveryFee = getOrderDeliveryFeeTotal(order);
        const nextFailedCount = customer.failedCodCount + 1;
        customerAutoBanned = nextFailedCount >= settings.autoBanFailedCodThreshold;

        if (!input.deliveryFeePaidByCustomer && deliveryFee > 0) {
          addedDebtPiasters = deliveryFee;
          await tx.insert(financialLedger).values({
            parentOrderId,
            driverId,
            customerId: customer.id,
            accountScope: "shipping",
            entryType: LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_ADDED,
            amountPiasters: deliveryFee,
            note: `Unpaid return delivery fee on ${order.orderNumber}`,
          });
        } else if (input.deliveryFeePaidByCustomer && deliveryFee > 0) {
          await tx.insert(financialLedger).values({
            parentOrderId,
            driverId,
            customerId: customer.id,
            shippingCompanyId,
            accountScope: "shipping",
            entryType: LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED,
            amountPiasters: deliveryFee,
            note: `Customer paid delivery fee on failed order ${order.orderNumber}`,
          });
        }

        await tx
          .update(users)
          .set({
            failedCodCount: nextFailedCount,
            unpaidDebtPiasters: customer.unpaidDebtPiasters + addedDebtPiasters,
            isBanned: customer.isBanned || customerAutoBanned,
            isCodBlocked: customer.isCodBlocked || customerAutoBanned,
            banReason: customerAutoBanned ? "Auto-banned after repeated failed COD deliveries" : customer.banReason,
            bannedAt: customerAutoBanned ? now : customer.bannedAt,
            tokenVersion: customerAutoBanned ? customer.tokenVersion + 1 : customer.tokenVersion,
            updatedAt: now,
          })
          .where(eq(users.id, customer.id));

        if (customerAutoBanned) {
          await revokeActiveRefreshTokens(tx, customer.id, now);
        }
      }
    }

    await tx.insert(orderStatusHistory).values({
      parentOrderId,
      actorUserId: driverId,
      actorRole: USER_ROLES.DRIVER,
      fromStatus: order.status,
      toStatus: PARENT_ORDER_STATUSES.RETURNING,
      note: input.note ?? input.reason,
    });

    return { updatedOrder, returnOtps, customerAutoBanned, addedDebtPiasters };
  });

  if (result.customerAutoBanned) {
    disconnectUserSockets(result.updatedOrder.customerId);
  } else {
    await emitAndPushToUser(
      result.updatedOrder.customerId,
      "order:delivery_failed",
      { parentOrderId, addedDebtPiasters: result.addedDebtPiasters },
      {
        title: "Otlob In - تعذر تسليم الطلب",
        body:
          result.addedDebtPiasters > 0
            ? `تم إرجاع الطلب وتسجيل رسوم التوصيل (${result.addedDebtPiasters / 100} ج) كمديونية; تكرار الرفض يؤدي لحظر الحساب.`
            : "تم إرجاع الطلب للمحلات.",
      },
    );
  }

  for (const r of result.returnOtps) {
    await emitAndPushToStore(
      r.storeId,
      "store:return_incoming",
      { parentOrderId, stopId: r.stopId, stopCode: r.stopCode },
      {
        title: "Otlob In - مرتجع قادم للمحل",
        body: `المندوب في طريقه لإرجاع الطلب ${r.stopCode}، برجاء تجهيز كود الإرجاع.`,
      },
    );
  }

  return {
    order: result.updatedOrder,
    returnOtps: result.returnOtps,
    customerAutoBanned: result.customerAutoBanned,
    addedDebtPiasters: result.addedDebtPiasters,
  };
}
