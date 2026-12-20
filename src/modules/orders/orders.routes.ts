import { desc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import { parentOrders } from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getCustomerDisplayStatus } from "../../services/order-lifecycle.service.ts";
import {
  cancelCustomerOrder,
  checkoutCustomerOrder,
  getCustomerOrderDetail,
} from "./checkout.service.ts";
import { getCustomerOrderTracking } from "./order-tracking.service.ts";
import { checkoutBody, orderIdParam } from "./orders.schema.ts";

export const ordersCoreRouter = Router();

ordersCoreRouter.post("/checkout", validate({ body: checkoutBody }), async (req, res) => {
  const { addressId, substitutionPreference } = req.body as z.infer<typeof checkoutBody>;
  const result = await checkoutCustomerOrder(req.user!.id, addressId, substitutionPreference);
  res.status(201).json(result);
});

ordersCoreRouter.get("/", async (req, res) => {
  const rows = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.customerId, req.user!.id))
    .orderBy(desc(parentOrders.createdAt))
    .limit(30);

  res.json({
    orders: rows.map((o) => ({
      ...o,
      displayStatus: getCustomerDisplayStatus(o.status),
    })),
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

ordersCoreRouter.post("/:id/cancel", validate({ params: orderIdParam }), async (req, res) => {
  const reason =
    typeof req.body?.reason === "string" ? req.body.reason.slice(0, 300) : "Cancelled by customer";
  const cancelledOrder = await cancelCustomerOrder(req.user!.id, Number(req.params.id), reason);
  res.json({ order: cancelledOrder });
});
