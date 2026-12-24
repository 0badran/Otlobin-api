import { Router } from "express";
import { validate } from "../../middlewares/validate.middleware.ts";
import { customerOrderView } from "../../services/customer-view.service.ts";
import { cancelCustomerOrderStop } from "./checkout.service.ts";
import { orderStopParams } from "./orders.schema.ts";

export const orderStopsRouter = Router();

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
    res.json({ order: customerOrderView(order) });
  },
);
