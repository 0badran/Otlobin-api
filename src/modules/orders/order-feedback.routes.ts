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

    const updated = await db.transaction(async (tx) => {
      const order = await getCustomerOrderOrThrow(tx, req.user!.id, orderId);
      if (order.status !== PARENT_ORDER_STATUSES.DELIVERED) {
        throw badRequest("يمكن تقييم الطلبات التي تم توصيلها فقط", "ORDER_NOT_DELIVERED");
      }

      let replaced = false;

      if (body.driverRating && order.driverId) {
        // The partial unique index is what decides: the insert either lands or finds the customer's
        // own rating for this driver on this order, which is then corrected in place. One row, so the
        // rating can never be counted twice.
        const inserted = await tx
          .insert(orderRatings)
          .values({
            parentOrderId: orderId,
            customerId: req.user!.id,
            driverId: order.driverId,
            targetType: "driver",
            rating: body.driverRating,
            comment: body.driverComment ?? null,
          })
          .onConflictDoNothing({
            target: [orderRatings.parentOrderId, orderRatings.driverId],
            where: sql`${orderRatings.targetType} = 'driver'`,
          })
          .returning({ id: orderRatings.id });

        if (inserted.length === 0) {
          replaced = true;
          await tx
            .update(orderRatings)
            .set({ rating: body.driverRating, comment: body.driverComment ?? null })
            .where(
              and(
                eq(orderRatings.parentOrderId, orderId),
                eq(orderRatings.driverId, order.driverId),
                eq(orderRatings.targetType, "driver"),
              ),
            );
        }
      }

      if (body.storeRatings) {
        for (const sr of body.storeRatings) {
          const [stop] = await tx
            .select()
            .from(orderStops)
            .where(and(eq(orderStops.id, sr.orderStopId), eq(orderStops.parentOrderId, orderId)));
          if (!stop) continue;

          const inserted = await tx
            .insert(orderRatings)
            .values({
              parentOrderId: orderId,
              orderStopId: stop.id,
              customerId: req.user!.id,
              storeId: stop.storeId,
              targetType: "store",
              rating: sr.rating,
              comment: sr.comment ?? null,
            })
            .onConflictDoNothing({
              target: [orderRatings.parentOrderId, orderRatings.storeId],
              where: sql`${orderRatings.targetType} = 'store'`,
            })
            .returning({ id: orderRatings.id });

          if (inserted.length === 0) {
            replaced = true;
            await tx
              .update(orderRatings)
              .set({ rating: sr.rating, comment: sr.comment ?? null })
              .where(
                and(
                  eq(orderRatings.parentOrderId, orderId),
                  eq(orderRatings.storeId, stop.storeId),
                  eq(orderRatings.targetType, "store"),
                ),
              );
          }

          // The average is recomputed from the rows that exist, so a corrected rating moves it once,
          // to the value it should be, rather than adding a second entry to a running total.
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

      return replaced;
    });

    res.status(updated ? 200 : 201).json({
      message: updated ? "تم تحديث التقييم بنجاح" : "تم إرسال التقييم بنجاح",
      updated,
    });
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
