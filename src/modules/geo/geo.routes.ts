import { Router } from "express";
import { z } from "zod";
import { EGYPT_GOVERNORATES } from "../../config/constants.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { reverseGeocode } from "../../services/geocoding.service.ts";
import { reverseGeocodeQuery } from "./geo.schema.ts";

export const geoRoutes = Router();

/**
 * Feeds the "use my current location" button: the app posts the device coordinates and gets back
 * the governorate, city and address it should prefill. `resolved: false` means the geocoder had
 * nothing for this point; the form is still usable, the admin types it in.
 */
geoRoutes.get(
  "/reverse",
  validate({ query: reverseGeocodeQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof reverseGeocodeQuery>;
    const result = await reverseGeocode(query.lat, query.lng);
    res.json({
      lat: query.lat,
      lng: query.lng,
      resolved: result !== null,
      governorate: result?.governorate ?? null,
      city: result?.city ?? null,
      addressText: result?.addressText ?? null,
    });
  },
);

/** The governorate dropdown, served from the API so the app never carries its own copy. */
geoRoutes.get("/governorates", (_req, res) => {
  res.json({
    governorates: EGYPT_GOVERNORATES.map(({ code, nameAr, nameEn }) => ({
      code,
      nameAr,
      nameEn,
    })),
  });
});
