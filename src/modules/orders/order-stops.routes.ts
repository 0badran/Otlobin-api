import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middlewares/validate.middleware.ts";
import { matchPreviewQuery, orderStopParams, replaceStopBody } from "./orders.schema.ts";
import {
  continueOrderAfterStopIssue,
  getStopAlternatives,
  previewMatchedItemsForStore,
  replaceStalledStop,
} from "./replacement.service.ts";

export const orderStopsRouter = Router();

orderStopsRouter.get(
  "/:id/stops/:stopId/alternatives",
  validate({ params: orderStopParams }),
  async (req, res) => {
    const alternatives = await getStopAlternatives(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.stopId),
    );
    res.json({ alternatives });
  },
);

orderStopsRouter.get(
  "/:id/stops/:stopId/match-preview",
  validate({ params: orderStopParams, query: matchPreviewQuery }),
  async (req, res) => {
    const { targetStoreId } = req.validatedQuery as z.infer<typeof matchPreviewQuery>;
    const preview = await previewMatchedItemsForStore(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.stopId),
      targetStoreId,
    );
    res.json(preview);
  },
);

orderStopsRouter.post(
  "/:id/stops/:stopId/continue",
  validate({ params: orderStopParams }),
  async (req, res) => {
    const order = await continueOrderAfterStopIssue(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.stopId),
    );
    res.json({ order });
  },
);

orderStopsRouter.post(
  "/:id/stops/:stopId/replace",
  validate({ params: orderStopParams, body: replaceStopBody }),
  async (req, res) => {
    const { newStoreId, items } = req.body as z.infer<typeof replaceStopBody>;
    const result = await replaceStalledStop(
      req.user!.id,
      Number(req.params.id),
      Number(req.params.stopId),
      newStoreId,
      items,
    );
    res.json(result);
  },
);
