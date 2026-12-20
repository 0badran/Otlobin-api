import { and, asc, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { PARENT_ORDER_STATUSES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  orderIssues,
  orderRatings,
  orderStops,
  stores,
} from "../../db/schema/index.ts";
import { imageUpload } from "../../middlewares/upload.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { customerIssueView } from "../../services/customer-view.service.ts";
import { saveCompressedImage } from "../../services/image.service.ts";
import { getCustomerOrderOrThrow } from "../../services/order-lifecycle.service.ts";
import { badRequest } from "../../utils/errors.ts";
import { createIssueBody, orderIdParam, rateOrderBody } from "./orders.schema.ts";

export const orderFeedbackRouter = Router();

orderFeedbackRouter.post(
  "/:id/rate",
  validate({ params: orderIdParam, body: rateOrderBody }),
  async (req, res) => {
    const orderId = Number(req.params.id);
    const body = req.body as z.infer<typeof rateOrderBody>;

    await db.transaction(async (tx) => {
      const order = await getCustomerOrderOrThrow(tx, req.user!.id, orderId);
      if (order.status !== PARENT_ORDER_STATUSES.DELIVERED) {
        throw badRequest("Only delivered orders can be rated", "ORDER_NOT_DELIVERED");
      }

      if (body.driverRating && order.driverId) {
        await tx.insert(orderRatings).values({
          parentOrderId: orderId,
          customerId: req.user!.id,
          driverId: order.driverId,
          targetType: "driver",
          rating: body.driverRating,
          comment: body.driverComment ?? null,
        });
      }

      if (body.storeRatings) {
        for (const sr of body.storeRatings) {
          const [stop] = await tx
            .select()
            .from(orderStops)
            .where(and(eq(orderStops.id, sr.orderStopId), eq(orderStops.parentOrderId, orderId)));
          if (!stop) continue;

          await tx.insert(orderRatings).values({
            parentOrderId: orderId,
            orderStopId: stop.id,
            customerId: req.user!.id,
            storeId: stop.storeId,
            targetType: "store",
            rating: sr.rating,
            comment: sr.comment ?? null,
          });

          const [agg] = await tx
            .select({
              avg: sql<number>`coalesce(avg(${orderRatings.rating}), 0)::float8`,
              cnt: sql<number>`count(*)::int`,
            })
            .from(orderRatings)
            .where(and(eq(orderRatings.storeId, stop.storeId), eq(orderRatings.targetType, "store")));

          await tx
            .update(stores)
            .set({ ratingAvg: Number((agg?.avg ?? 0).toFixed(2)), ratingCount: agg?.cnt ?? 0 })
            .where(eq(stores.id, stop.storeId));
        }
      }
    });

    res.status(201).json({ message: "Rating submitted" });
  },
);

orderFeedbackRouter.post(
  "/:id/issues",
  validate({ params: orderIdParam }),
  imageUpload.single("photo"),
  validate({ body: createIssueBody }),
  async (req, res) => {
    const orderId = Number(req.params.id);
    const body = req.body as z.infer<typeof createIssueBody>;

    const order = await getCustomerOrderOrThrow(db, req.user!.id, orderId);

    let photoUrl: string | null = null;
    if (req.file) {
      photoUrl = await saveCompressedImage(req.file.buffer, "issues");
    }

    const [issue] = await db
      .insert(orderIssues)
      .values({
        parentOrderId: orderId,
        orderStopId: body.orderStopId ?? null,
        customerId: req.user!.id,
        issueType: body.issueType,
        description: body.description,
        photoUrl,
      })
      .returning();

    res.status(201).json({ issue: customerIssueView(issue, order.orderNumber) });
  },
);

/**
 * The complaints on one order, oldest first, each with the admin's answer. The order has to be the
 * caller's, through the same helper every customer order route uses, so another customer's order
 * answers 404 rather than an empty list.
 */
orderFeedbackRouter.get(
  "/:id/issues",
  validate({ params: orderIdParam }),
  async (req, res) => {
    const orderId = Number(req.params.id);
    const order = await getCustomerOrderOrThrow(db, req.user!.id, orderId);

    const rows = await db
      .select()
      .from(orderIssues)
      .where(eq(orderIssues.parentOrderId, orderId))
      .orderBy(asc(orderIssues.createdAt), asc(orderIssues.id));

    res.json({
      issues: rows.map((issue) => customerIssueView(issue, order.orderNumber)),
    });
  },
);
