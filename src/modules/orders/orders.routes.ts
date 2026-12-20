import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import { parentOrders } from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { customerOrderView } from "../../services/customer-view.service.ts";
import { getParentStatusesForDisplay } from "../../services/order-lifecycle.service.ts";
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
    conditions.push(inArray(parentOrders.status, getParentStatusesForDisplay(status)));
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
  res.json({
    orders: page.map((order) => customerOrderView(order)),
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
    typeof req.body?.reason === "string" ? req.body.reason.slice(0, 300) : "Cancelled by customer";
  const cancelledOrder = await cancelCustomerOrder(req.user!.id, Number(req.params.id), reason);
  res.json({ order: customerOrderView(cancelledOrder) });
});
