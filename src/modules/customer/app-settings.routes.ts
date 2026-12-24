import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { computeHeaderDeliveryTime } from "../../services/routing.service.ts";
import { optionalCoordsQuery } from "./customer.schema.ts";

export const appSettingsRouter = Router();

/**
 * What the customer app needs before anyone signs in: how to reach support, the terms, and the
 * minimum order it has to warn about. Written field by field on purpose. The settings row also holds
 * the platform's own configuration, commission and the delivery-side timings, and none of that
 * belongs to a customer or to a page anyone can open.
 */
appSettingsRouter.get(
  "/app-settings",
  validate({ query: optionalCoordsQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof optionalCoordsQuery>;
    const settings = await getPlatformSettingsRow();
    const customerCoords =
      query.lat !== undefined && query.lng !== undefined ? { lat: query.lat, lng: query.lng } : null;
    const deliveryTime = await computeHeaderDeliveryTime(customerCoords, settings);

    res.json({
      supportPhone: settings.supportPhone,
      supportWhatsapp: settings.supportWhatsapp,
      supportEmail: settings.supportEmail,
      termsUrl: settings.termsUrl,
      minOrderEnabled: settings.minOrderEnabled,
      minOrderAmountPiasters: settings.minOrderAmountPiasters,
      baseDeliveryMinutes: settings.baseDeliveryMinutes,
      extraStopDeliveryMinutes: settings.extraStopDeliveryMinutes,
      deliveryTimeBufferMinutes: settings.deliveryTimeBufferMinutes,
      deliveryTime,
    });
  },
);
