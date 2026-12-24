import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import { orderItems, orderStops, parentOrders, stores } from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { customerOrderView } from "../../services/customer-view.service.ts";
import {
  getParentStatusesForCustomerFilter,
  isStopDropped,
} from "../../services/order-lifecycle.service.ts";
import {
  cancelCustomerOrder,
  checkoutCustomerOrder,
  confirmCustomerReceipt,
  getCustomerOrderDetail,
} from "./checkout.service.ts";
import { getCustomerOrderTracking } from "./order-tracking.service.ts";
import { reorderCustomerOrder } from "./reorder.service.ts";
import { checkoutBody, listOrdersQuery, orderIdParam } from "./orders.schema.ts";

export const ordersCoreRouter = Router();

ordersCoreRouter.post("/checkout", validate({ body: checkoutBody }), async (req, res) => {
  const { addressId, substitutionPreference, idempotencyKey } = req.body as z.infer<
    typeof checkoutBody
  >;
  const result = await checkoutCustomerOrder(
    req.user!.id,
    addressId,
    substitutionPreference,
    idempotencyKey,
  );
  // A retry answers with the order the first call created, so it is a 200 rather than a new 201.
  res.status(result.replayed ? 200 : 201).json(result);
});

ordersCoreRouter.get("/", validate({ query: listOrdersQuery }), async (req, res) => {
  const { cursor, limit, status } = req.validatedQuery as z.infer<typeof listOrdersQuery>;

  const conditions = [eq(parentOrders.customerId, req.user!.id)];
  if (status !== undefined) {
    conditions.push(inArray(parentOrders.status, getParentStatusesForCustomerFilter(status)));
  }
  if (cursor !== undefined) {
    // Paged by id, which is written in the order the orders were placed, so a new order arriving
    // while the customer is scrolling cannot shift the next page.
    conditions.push(lt(parentOrders.id, cursor));
  }

  const rows = await db
    .select()
    .from(parentOrders)
    .where(and(...conditions))
    .orderBy(desc(parentOrders.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const orderIds = page.map((order) => order.id);

  const stopRows =
    orderIds.length > 0
      ? await db
          .select({
            stopId: orderStops.id,
            parentOrderId: orderStops.parentOrderId,
            status: orderStops.status,
            storeName: stores.name,
          })
          .from(orderStops)
          .innerJoin(stores, eq(orderStops.storeId, stores.id))
          .where(inArray(orderStops.parentOrderId, orderIds))
          .orderBy(asc(orderStops.sequenceOrder), asc(orderStops.id))
      : [];

  const stopIds = stopRows.map((s) => s.stopId);
  const itemCountRows =
    stopIds.length > 0
      ? await db
          .select({
            orderStopId: orderItems.orderStopId,
            activeQty: sql<number>`coalesce(sum(${orderItems.quantity}) filter (where not ${orderItems.isRemovedByStore}), 0)::int`,
            totalQty: sql<number>`coalesce(sum(${orderItems.quantity}), 0)::int`,
          })
          .from(orderItems)
          .where(inArray(orderItems.orderStopId, stopIds))
          .groupBy(orderItems.orderStopId)
      : [];

  const stopsByOrderId = new Map<number, typeof stopRows>();
  for (const row of stopRows) {
    const list = stopsByOrderId.get(row.parentOrderId);
    if (list) {
      list.push(row);
    } else {
      stopsByOrderId.set(row.parentOrderId, [row]);
    }
  }

  const itemCountsByStopId = new Map<number, { activeQty: number; totalQty: number }>();
  for (const row of itemCountRows) {
    itemCountsByStopId.set(row.orderStopId, {
      activeQty: row.activeQty,
      totalQty: row.totalQty,
    });
  }

  res.json({
    orders: page.map((order) => {
      const stopsForOrder = stopsByOrderId.get(order.id) ?? [];
      const activeStops = stopsForOrder.filter((s) => !isStopDropped(s.status));
      const displayStops = activeStops.length > 0 ? activeStops : stopsForOrder;
      const storeNames = [...new Set(displayStops.map((s) => s.storeName))];
      const activeItemsCount = displayStops.reduce(
        (sum, s) => sum + (itemCountsByStopId.get(s.stopId)?.activeQty ?? 0),
        0,
      );
      const itemsCount =
        activeStops.length > 0 || activeItemsCount > 0
          ? activeItemsCount
          : displayStops.reduce(
              (sum, s) => sum + (itemCountsByStopId.get(s.stopId)?.totalQty ?? 0),
              0,
            );
      return {
        ...customerOrderView(order),
        storeNames,
        itemsCount,
      };
    }),
    nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  });
});

ordersCoreRouter.get("/:id", validate({ params: orderIdParam }), async (req, res) => {
  const result = await getCustomerOrderDetail(req.user!.id, Number(req.params.id));
  res.json(result);
});

ordersCoreRouter.get("/:id/tracking", validate({ params: orderIdParam }), async (req, res) => {
  const result = await getCustomerOrderTracking(req.user!.id, Number(req.params.id));
  res.json(result);
});

ordersCoreRouter.post("/:id/reorder", validate({ params: orderIdParam }), async (req, res) => {
  const result = await reorderCustomerOrder(req.user!.id, Number(req.params.id));
  res.json(result);
});

ordersCoreRouter.post(
  "/:id/confirm-receipt",
  validate({ params: orderIdParam }),
  async (req, res) => {
    const order = await confirmCustomerReceipt(req.user!.id, Number(req.params.id));
    res.json({ order: customerOrderView(order) });
  },
);

ordersCoreRouter.post("/:id/cancel", validate({ params: orderIdParam }), async (req, res) => {
  const reason =
    typeof req.body?.reason === "string" ? req.body.reason.slice(0, 300) : "تم الإلغاء بناءً على طلب العميل";
  const cancelledOrder = await cancelCustomerOrder(req.user!.id, Number(req.params.id), reason);
  res.json({ order: customerOrderView(cancelledOrder) });
});
