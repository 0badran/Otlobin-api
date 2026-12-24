import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";
import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";
import { env } from "../config/env.ts";
import { BRAND_NAME, PARENT_ORDER_STATUSES, USER_ROLES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import {
  deviceTokens,
  notifications,
  orderStops,
  parentOrders,
  stores,
  storeUsers,
  users,
} from "../db/schema/index.ts";
import { getSocketIO } from "../realtime/socket.ts";
import { isStopDropped } from "./order-lifecycle.service.ts";
import { orderAreaLabel } from "../utils/order-area.ts";
import type { AddressSnapshot } from "../db/schema/orders.ts";

export const logger = pino({
  level: "info",
});

let firebaseInitialized = false;

function getFirebaseMessaging(): Messaging | null {
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    return null;
  }
  if (!firebaseInitialized && getApps().length === 0) {
    initializeApp({
      credential: cert({
        projectId: env.FIREBASE_PROJECT_ID,
        clientEmail: env.FIREBASE_CLIENT_EMAIL,
        privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
      }),
    });
    firebaseInitialized = true;
  }
  return getMessaging();
}

export interface PushNotificationInput {
  userIds: number[];
  title: string;
  body: string;
  data?: Record<string, string>;
  highPrioritySound?: boolean;
}

/**
 * Sends FCM push notifications to all active devices of the given user IDs,
 * falling back cleanly to structured console logging when Firebase env keys are absent.
 */
export async function sendPushToUsers(input: PushNotificationInput): Promise<void> {
  if (input.userIds.length === 0) {
    return;
  }

  const tokens = await db
    .select({ id: deviceTokens.id, token: deviceTokens.token, userId: deviceTokens.userId })
    .from(deviceTokens)
    .where(and(inArray(deviceTokens.userId, input.userIds), eq(deviceTokens.isActive, true)));

  if (tokens.length === 0) {
    logger.info({ userIds: input.userIds, title: input.title }, "[FCM Adapter] No registered devices; logged alert");
    return;
  }

  const messaging = getFirebaseMessaging();
  if (!messaging) {
    logger.info(
      {
        userIds: input.userIds,
        tokenCount: tokens.length,
        title: input.title,
        body: input.body,
        data: input.data,
      },
      "[FCM Console Adapter] Push notification dispatched",
    );
    return;
  }

  const fcmTokens = tokens.map((t) => t.token);
  const response = await messaging.sendEachForMulticast({
    tokens: fcmTokens,
    notification: {
      title: input.title,
      body: input.body,
    },
    data: input.data,
    android: {
      priority: "high",
      notification: input.highPrioritySound
        ? { sound: "default", channelId: "otlob_in_urgent_alerts" }
        : undefined,
    },
  });

  // Deactivate invalid/expired FCM tokens returned by Firebase.
  const invalidIds: number[] = [];
  response.responses.forEach((res, idx) => {
    if (!res.success && res.error?.code === "messaging/registration-token-not-registered") {
      invalidIds.push(tokens[idx].id);
    }
  });
  if (invalidIds.length > 0) {
    await db
      .update(deviceTokens)
      .set({ isActive: false })
      .where(inArray(deviceTokens.id, invalidIds));
  }
}

export async function emitAndPushToUser(
  userId: number,
  event: string,
  payload: Record<string, unknown>,
  push?: { title: string; body: string; highPrioritySound?: boolean },
): Promise<void> {
  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit(event, payload);
  }
  if (push) {
    // A push is only seen once. The row keeps it in the person's list, so a notification that came
    // in while the phone was off is still there to read later.
    await db.insert(notifications).values({ userId, type: event, body: push.body });
    await sendPushToUsers({
      userIds: [userId],
      title: push.title,
      body: push.body,
      highPrioritySound: push.highPrioritySound,
      data: { event, payload: JSON.stringify(payload) },
    });
  }
}

export async function emitAndPushToStore(
  storeId: number,
  event: string,
  payload: Record<string, unknown>,
  push?: { title: string; body: string; highPrioritySound?: boolean },
): Promise<void> {
  const io = getSocketIO();
  if (io) {
    io.to(`store:${storeId}`).emit(event, payload);
  }
  if (push) {
    const staff = await db
      .select({ userId: storeUsers.userId })
      .from(storeUsers)
      .where(eq(storeUsers.storeId, storeId));
    const userIds = staff.map((s) => s.userId);
    await sendPushToUsers({
      userIds,
      title: push.title,
      body: push.body,
      highPrioritySound: push.highPrioritySound,
      data: { event, storeId: String(storeId), payload: JSON.stringify(payload) },
    });
  }
}

export async function emitAndPushToAdmins(
  event: string,
  payload: Record<string, unknown>,
  push?: { title: string; body: string },
): Promise<void> {
  const io = getSocketIO();
  if (io) {
    io.to("admin:alerts").emit(event, payload);
  }
  if (push) {
    const admins = await db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.role, [USER_ROLES.ADMIN, USER_ROLES.SHIPPING_COMPANY]));
    await sendPushToUsers({
      userIds: admins.map((a) => a.id),
      title: push.title,
      body: push.body,
      highPrioritySound: true,
      data: { event, payload: JSON.stringify(payload) },
    });
  }
}

/**
 * Announces a newly available order to every active shipping company.
 * Socket for dashboards that are open, FCM for the ones that are not. Call this wherever an
 * order reaches ready_for_driver so a new call site cannot forget the company side.
 */
export interface DriverAssignmentStopBrief {
  stopId: number;
  stopCode: string;
  storeName: string;
  storeAddress: string;
  storePhone: string;
  storePayPiasters: number;
}

export interface DriverAssignmentBrief {
  parentOrderId: number;
  orderNumber: string;
  areaNameAr: string;
  storesCount: number;
  stops: DriverAssignmentStopBrief[];
  totalStorePayPiasters: number;
  totalCustomerDuePiasters: number;
}

/**
 * The driver's assignment brief: what he has to go and collect, from where, for how much. This is
 * the only thing that tells a driver he has work, since he no longer sees a pool of orders, so it
 * carries the stops themselves rather than an id he would have to come back for.
 */
export function buildDriverAssignmentAnnouncement(brief: DriverAssignmentBrief) {
  return {
    payload: brief,
    title: "Otlob In - طلب جديد",
    body: `طلب ${brief.orderNumber} - ${brief.storesCount} محل - ${brief.totalStorePayPiasters / 100} ج.م للمحلات`,
  };
}

export async function loadDriverAssignmentBrief(
  parentOrderId: number,
): Promise<DriverAssignmentBrief | null> {
  const [order] = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, parentOrderId));
  if (!order) {
    return null;
  }

  const rows = await db
    .select({
      stopId: orderStops.id,
      stopCode: orderStops.stopCode,
      status: orderStops.status,
      storeName: stores.name,
      storeAddress: stores.addressText,
      storePhone: stores.phone,
      storePayPiasters: orderStops.driverPayStorePiasters,
    })
    .from(orderStops)
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .where(eq(orderStops.parentOrderId, parentOrderId))
    .orderBy(orderStops.sequenceOrder);

  const stops = rows
    .filter((row) => !isStopDropped(row.status))
    .map(({ status: _status, ...stop }) => stop);

  return {
    parentOrderId: order.id,
    orderNumber: order.orderNumber,
    areaNameAr: orderAreaLabel(order.addressSnapshot),
    storesCount: stops.length,
    stops,
    totalStorePayPiasters: order.totalDriverPayStoresPiasters,
    totalCustomerDuePiasters: order.totalCustomerDuePiasters,
  };
}

/** Tells one driver he has been given this order, with the full brief on his phone. */
export async function notifyDriverAssigned(parentOrderId: number, driverId: number): Promise<void> {
  const brief = await loadDriverAssignmentBrief(parentOrderId);
  if (!brief) {
    return;
  }
  const { payload, title, body } = buildDriverAssignmentAnnouncement(brief);
  await emitAndPushToUser(
    driverId,
    "driver:assigned_order",
    payload as unknown as Record<string, unknown>,
    {
    title,
    body,
    highPrioritySound: true,
  });
}

/**
 * Tells the shipping company that the driver it assigned has still not collected anything from the
 * stores. It names the driver and the order, and nothing else happens: no order state moves, no one
 * else is told, and the driver keeps the order. It is a nudge to the company that owns him.
 */
export async function notifyCompanyDriverNoPickup(input: {
  companyUserId: number;
  parentOrderId: number;
  orderNumber: string;
  driverId: number;
  driverName: string;
  assignedAt: Date;
  minutesWaited: number;
}): Promise<void> {
  await emitAndPushToUser(
    input.companyUserId,
    "company:driver_no_pickup",
    {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      driverId: input.driverId,
      driverName: input.driverName,
      assignedAt: input.assignedAt,
      minutesWaited: input.minutesWaited,
    },
    {
      title: "Otlob In - السائق لم يستلم بعد",
      body: `السائق ${input.driverName} لم يستلم أي شيء من المحلات بعد (طلب ${input.orderNumber})`,
      highPrioritySound: true,
    },
  );
}

export async function notifyStoreNewStop(
  storeId: number,
  data: {
    parentOrderId: number;
    orderNumber: string;
    stopId: number;
    stopCode: string;
    slaDeadlineAt: Date;
  },
  title = "Otlob In - طلب جديد",
): Promise<void> {
  await emitAndPushToStore(storeId, "store:new_stop", data, {
    title,
    body: `طلب جديد ${data.stopCode} بانتظار موافقتك خلال 5 دقائق`,
    highPrioritySound: true,
  });
}

/**
 * The pre-acceptance announcement for a shipping company: where the order goes, what it is worth
 * and how many stops it has. No order number, no store, no fee breakdown; the phone shows exactly
 * what the board shows, so a company cannot learn more from a push than from the app.
 */
export function buildAvailableOrderAnnouncement(order: {
  id: number;
  stopsCount: number;
  totalDriverPayStoresPiasters: number;
  addressSnapshot: AddressSnapshot | null;
}) {
  const areaNameAr = orderAreaLabel(order.addressSnapshot);
  return {
    payload: {
      parentOrderId: order.id,
      areaNameAr,
      // What the company actually hands the stores: the goods minus the app's commission, summed
      // over the order's stops. Not what the customer pays, which includes the delivery fee and any
      // debt collected at the door.
      storePayPiasters: order.totalDriverPayStoresPiasters,
      storesCount: order.stopsCount,
    },
    title: "Otlob In - طلب جديد متاح",
    body: `طلب جديد في ${areaNameAr} - ${order.stopsCount} محل - ${order.totalDriverPayStoresPiasters / 100} ج.م للمحلات`,
  };
}

export async function notifyOrderAvailableForDispatch(order: {
  id: number;
  orderNumber: string;
  stopsCount: number;
  totalDriverPayStoresPiasters: number;
  addressSnapshot: AddressSnapshot | null;
}): Promise<void> {
  // Before a company takes an order it is told only where the order goes, what it will pay the
  // stores and how many stops it has. Store names, addresses and phones stay hidden until it
  // assigns a driver.
  const { payload, title, body } = buildAvailableOrderAnnouncement(order);

  const io = getSocketIO();
  if (io) {
    io.to("shipping_companies").emit("company:order_available", payload);
  }

  const companies = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, USER_ROLES.SHIPPING_COMPANY), eq(users.isActive, true)));

  await sendPushToUsers({
    userIds: companies.map((c) => c.id),
    title,
    body,
    highPrioritySound: true,
    data: { event: "company:order_available", payload: JSON.stringify(payload) },
  });
}

export async function notifyCustomerItemDecisionRequired(input: {
  customerId: number;
  parentOrderId: number;
  orderNumber: string;
  stopId: number;
  substitutionId: number;
  itemName: string;
  storeName: string;
  substituteName: string;
  substituteUnitPricePiasters: number;
  originalUnitPricePiasters: number;
  expiresAt: Date;
}): Promise<void> {
  await emitAndPushToUser(
    input.customerId,
    "order:item_decision_required",
    {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      stopId: input.stopId,
      substitutionId: input.substitutionId,
      itemName: input.itemName,
      storeName: input.storeName,
      substituteName: input.substituteName,
      substituteUnitPricePiasters: input.substituteUnitPricePiasters,
      originalUnitPricePiasters: input.originalUnitPricePiasters,
      options: ["substitute", "refund"],
      expiresAt: input.expiresAt,
    },
    {
      title: "Otlob In - صنف غير متوفر",
      body: `الصنف ${input.itemName} غير متوفر في ${input.storeName}. البديل ${input.substituteName} بـ ${input.substituteUnitPricePiasters / 100} ج.م، أو استرداد القيمة خلال 10 دقائق.`,
      highPrioritySound: true,
    },
  );
}

/** The answer to one item, or its window closing: the customer is told what it cost him. */
export async function notifyCustomerItemDecisionResolved(input: {
  customerId: number;
  parentOrderId: number;
  orderNumber: string;
  itemName: string;
  outcome: "substituted" | "refunded";
  chargedUnitPricePiasters: number;
  quantity: number;
}): Promise<void> {
  const total = (input.chargedUnitPricePiasters * input.quantity) / 100;
  await emitAndPushToUser(
    input.customerId,
    "order:item_decision_resolved",
    {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      itemName: input.itemName,
      outcome: input.outcome,
      chargedUnitPricePiasters: input.chargedUnitPricePiasters,
      quantity: input.quantity,
    },
    {
      title: "Otlob In",
      body:
        input.outcome === "substituted"
          ? `تم استبدال ${input.itemName} في طلبك ${input.orderNumber} بقيمة ${total} ج.م`
          : `تم استرداد قيمة ${input.itemName} من طلبك ${input.orderNumber}`,
    },
  );
}

/** The store changed. No question, no buttons: the same items from another store at the same bill. */
export async function notifyCustomerStoreChanged(input: {
  customerId: number;
  parentOrderId: number;
  orderNumber: string;
  oldStoreName: string;
  newStoreName: string;
}): Promise<void> {
  await emitAndPushToUser(
    input.customerId,
    "order:store_changed",
    {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      oldStoreName: input.oldStoreName,
      newStoreName: input.newStoreName,
    },
    {
      title: "Otlob In - تم تغيير المحل",
      body: `تم استبدال محل ${input.oldStoreName} بمحل ${input.newStoreName} لنفس الأصناف وبنفس القيمة في طلبك ${input.orderNumber}.`,
    },
  );
}

/** One store's part came off the order and its value came off the bill. Still no question. */
export async function notifyCustomerStoreRemoved(input: {
  customerId: number;
  parentOrderId: number;
  orderNumber: string;
  storeName: string;
  totalCustomerDuePiasters: number;
}): Promise<void> {
  await emitAndPushToUser(
    input.customerId,
    "order:store_removed",
    {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      storeName: input.storeName,
      totalCustomerDuePiasters: input.totalCustomerDuePiasters,
    },
    {
      title: "Otlob In - تحديث على طلبك",
      body: `لم نتمكن من توفير أصناف محل ${input.storeName}؛ تم استبعادها من طلبك واسترداد قيمتها. إجمالي طلبك الآن ${input.totalCustomerDuePiasters / 100} ج.م.`,
    },
  );
}

const CANCEL_REASON_LABELS_AR: Record<string, string> = {
  "Cancelled by customer": "تم الإلغاء بناءً على طلبك",
  "Customer cancelled the last store on the order": "تم إلغاء آخر متجر في الطلب بناءً على طلبك",
  "No store could supply the order": "لم يتمكن أي متجر من توفير أصناف الطلب",
  "Store rejected the order": "تعذر قبول الطلب من المتجر",
  "Emergency store cancellation": "إلغاء طارئ من المتجر",
  "Every item was unavailable after acceptance": "عدم توفر جميع الأصناف في المتجر",
};

/**
 * Translates known internal English cancellation reasons into clear Arabic text while preserving
 * any custom reason written by the customer or store as-is.
 */
export function formatCancelReasonAr(reason: string | null | undefined): string {
  const trimmed = reason?.trim();
  if (!trimmed) {
    return "لم يتم تحديد سبب";
  }
  const exact = CANCEL_REASON_LABELS_AR[trimmed];
  if (exact) {
    return exact;
  }
  if (/^No answer within \d+ minutes$/i.test(trimmed)) {
    return "انتهت مهلة رد المتجر دون تأكيد";
  }
  return trimmed;
}

export interface CustomerOrderCancelledNotice {
  customerId: number;
  parentOrderId: number;
  orderNumber: string;
  status: string;
  cancelReason: string | null;
}

/**
 * Builds the socket/FCM payload and Arabic notification text for a cancelled order.
 */
export function buildCustomerOrderCancelledAnnouncement(input: CustomerOrderCancelledNotice) {
  const reasonAr = formatCancelReasonAr(input.cancelReason);
  return {
    payload: {
      parentOrderId: input.parentOrderId,
      orderNumber: input.orderNumber,
      status: input.status,
      displayStatus: "cancelled",
      reason: reasonAr,
    },
    title: "Otlob In - تم إلغاء الطلب",
    body: `تم إلغاء طلبك ${input.orderNumber} (الحالة: ملغي). السبب: ${reasonAr}`,
  };
}

/**
 * Sends an instant cancellation notification (Socket.io + high-priority FCM push + persisted
 * notifications row) to the customer with the order's status and Arabic reason.
 */
export async function notifyCustomerOrderCancelled(
  input: CustomerOrderCancelledNotice,
): Promise<void> {
  const { payload, title, body } = buildCustomerOrderCancelledAnnouncement(input);
  await emitAndPushToUser(input.customerId, "order:cancelled", payload, {
    title,
    body,
    highPrioritySound: true,
  });
}

export interface StopRejectionAnnouncement {
  order: {
    id: number;
    customerId: number;
    orderNumber: string;
    stopsCount: number;
    totalDriverPayStoresPiasters: number;
    totalCustomerDuePiasters: number;
    addressSnapshot: AddressSnapshot | null;
    cancelReason: string | null;
  };
  newStatus: string;
  oldStoreName: string;
  replacement: {
    newStopId: number;
    storeId: number;
    storeName: string;
    stopCode: string;
    slaDeadlineAt: Date;
  } | null;
  orderCancelled: boolean;
}

/**
 * Tells everyone who needs to know that a stop left the order: the store that took it over, and the
 * customer, who is told what changed and is never asked about it.
 */
export async function announceStopRejection(rejection: StopRejectionAnnouncement): Promise<void> {
  if (rejection.replacement) {
    await notifyStoreNewStop(
      rejection.replacement.storeId,
      {
        parentOrderId: rejection.order.id,
        orderNumber: rejection.order.orderNumber,
        stopId: rejection.replacement.newStopId,
        stopCode: rejection.replacement.stopCode,
        slaDeadlineAt: rejection.replacement.slaDeadlineAt,
      },
      "Otlob In - طلب بديل جديد",
    );
    await notifyCustomerStoreChanged({
      customerId: rejection.order.customerId,
      parentOrderId: rejection.order.id,
      orderNumber: rejection.order.orderNumber,
      oldStoreName: rejection.oldStoreName,
      newStoreName: rejection.replacement.storeName,
    });
  } else if (rejection.orderCancelled) {
    await notifyCustomerOrderCancelled({
      customerId: rejection.order.customerId,
      parentOrderId: rejection.order.id,
      orderNumber: rejection.order.orderNumber,
      status: rejection.newStatus,
      cancelReason: rejection.order.cancelReason,
    });
  } else {
    await notifyCustomerStoreRemoved({
      customerId: rejection.order.customerId,
      parentOrderId: rejection.order.id,
      orderNumber: rejection.order.orderNumber,
      storeName: rejection.oldStoreName,
      totalCustomerDuePiasters: rejection.order.totalCustomerDuePiasters,
    });
  }

  if (rejection.newStatus === PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
    await notifyOrderAvailableForDispatch({
      id: rejection.order.id,
      orderNumber: rejection.order.orderNumber,
      stopsCount: rejection.order.stopsCount,
      totalDriverPayStoresPiasters: rejection.order.totalDriverPayStoresPiasters,
      addressSnapshot: rejection.order.addressSnapshot,
    });
    await emitAndPushToUser(
      rejection.order.customerId,
      "order:status_changed",
      { parentOrderId: rejection.order.id, status: rejection.newStatus },
      { title: "Otlob In", body: `تم تأكيد طلبك ${rejection.order.orderNumber} وجاري تجهيزه` },
    );
  }
}

export interface MasterProductDraftNotice {
  masterProductId: number;
  nameAr: string;
  barcode: string | null;
  storeId: number;
  storeName: string;
}

/**
 * A scan by any store can put a new entry into the catalogue queue. Without this the draft exists
 * and nobody knows, which is how the queue fills up with entries no store can ever link to.
 */
export async function notifyAdminsMasterProductDraft(
  input: MasterProductDraftNotice,
): Promise<void> {
  await emitAndPushToAdmins(
    "admin:master_product_draft",
    {
      masterProductId: input.masterProductId,
      nameAr: input.nameAr,
      barcode: input.barcode,
      storeId: input.storeId,
      storeName: input.storeName,
    },
    {
      title: "Otlob In - مسودة جديدة في الكتالوج",
      body: `${input.storeName} أرسل مسودة: ${input.nameAr}${
        input.barcode ? ` (${input.barcode})` : ""
      }`,
    },
  );
}

const MASTER_FIELD_LABELS_AR: Record<string, string> = {
  nameAr: "الاسم",
  nameEn: "الاسم الإنجليزي",
  brand: "الماركة",
  description: "الوصف",
  unitType: "الوحدة",
  imageUrl: "الصورة",
  barcode: "الباركود",
  categoryId: "التصنيف",
};

function masterFieldLabelsAr(fields: string[]): string {
  return fields.map((field) => MASTER_FIELD_LABELS_AR[field] ?? field).join("، ");
}

export interface MasterProductApprovedNotice {
  masterProductId: number;
  nameAr: string;
  storeId: number;
  changes: Array<{ field: string; from: string | null; to: string | null }>;
}

/**
 * The submitter is told what the admin changed, together with the approval, so a store that scanned
 * one thing does not silently end up with another on its shelf.
 */
export async function notifyStoreMasterProductApproved(
  input: MasterProductApprovedNotice,
): Promise<void> {
  const changedFields = input.changes.map((change) => change.field);
  const body =
    changedFields.length === 0
      ? `تم اعتماد صنفك ${input.nameAr} في الكتالوج.`
      : `تم اعتماد صنفك ${input.nameAr} في الكتالوج بعد تعديل: ${masterFieldLabelsAr(changedFields)}.`;

  await emitAndPushToStore(
    input.storeId,
    "store:master_product_approved",
    {
      masterProductId: input.masterProductId,
      nameAr: input.nameAr,
      changes: input.changes,
    },
    { title: "Otlob In - تم اعتماد صنفك", body },
  );
}

export interface MasterProductRejectedNotice {
  masterProductId: number;
  nameAr: string;
  storeId: number;
  reason: string;
}

/**
 * A rejected draft used to vanish without a word. The store scanned the product and is waiting on
 * it, so the reason the admin gave travels with the rejection.
 */
export async function notifyStoreMasterProductRejected(
  input: MasterProductRejectedNotice,
): Promise<void> {
  await emitAndPushToStore(
    input.storeId,
    "store:master_product_rejected",
    {
      masterProductId: input.masterProductId,
      nameAr: input.nameAr,
      reason: input.reason,
    },
    {
      title: "Otlob In - لم يتم اعتماد صنفك",
      body: `لم يتم اعتماد مسودة ${input.nameAr}. السبب: ${input.reason}`,
    },
  );
}
