import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middlewares/validate.middleware.ts";
import { notifyCustomerItemDecisionResolved } from "../../services/notification.service.ts";
import { getCustomerDisplayStatus } from "../../services/order-lifecycle.service.ts";
import { resolveItemDecision } from "../../services/substitution.service.ts";
import { cancelCustomerOrderStop } from "./checkout.service.ts";
import {
  orderStopParams,
  substitutionDecisionBody,
  substitutionDecisionParams,
} from "./orders.schema.ts";

export const orderStopsRouter = Router();

/**
 * The customer's answer to one item the store could not supply: take the substitute the store
 * proposed, or take the money back. Nothing else is on offer, and the answer only counts until the
 * store hands that part of the order to the driver.
 */
orderStopsRouter.post(
  "/:id/substitutions/:substitutionId",
  validate({ params: substitutionDecisionParams, body: substitutionDecisionBody }),
  async (req, res) => {
    const { action } = req.body as z.infer<typeof substitutionDecisionBody>;
    const result = await resolveItemDecision(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.substitutionId),
      action,
    );

    await notifyCustomerItemDecisionResolved({
      customerId: req.user!.id,
      parentOrderId: result.order.id,
      orderNumber: result.order.orderNumber,
      itemName: result.itemName,
      outcome: action === "substitute" ? "substituted" : "refunded",
      chargedUnitPricePiasters: result.chargedUnitPricePiasters,
      quantity: result.quantity,
    });

    res.json({
      order: { ...result.order, displayStatus: getCustomerDisplayStatus(result.order.status) },
      decision: { action: result.action, itemName: result.itemName },
    });
  },
);

/**
 * Cancels one store's part of an order, before that store has handed anything to the driver. The
 * rest of the order carries on; only when it was the last part left does the order end.
 */
orderStopsRouter.post(
  "/:id/stops/:stopId/cancel",
  validate({ params: orderStopParams }),
  async (req, res) => {
    const order = await cancelCustomerOrderStop(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.stopId),
    );
    res.json({ order });
  },
);
