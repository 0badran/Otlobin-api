import { Router } from "express";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";

export const appSettingsRouter = Router();

/**
 * What the customer app needs before anyone signs in: how to reach support, the terms, and the
 * minimum order it has to warn about. Written field by field on purpose. The settings row also holds
 * the platform's own configuration, commission and the delivery-side timings, and none of that
 * belongs to a customer or to a page anyone can open.
 */
appSettingsRouter.get("/app-settings", async (_req, res) => {
  const settings = await getPlatformSettingsRow();
  res.json({
    supportPhone: settings.supportPhone,
    supportWhatsapp: settings.supportWhatsapp,
    supportEmail: settings.supportEmail,
    termsUrl: settings.termsUrl,
    minOrderEnabled: settings.minOrderEnabled,
    minOrderAmountPiasters: settings.minOrderAmountPiasters,
    baseDeliveryMinutes: settings.baseDeliveryMinutes,
    extraStopDeliveryMinutes: settings.extraStopDeliveryMinutes,
  });
});
