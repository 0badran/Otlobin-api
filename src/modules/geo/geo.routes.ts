import { Router } from "express";
import { z } from "zod";
import { geoCheckLimiter, geoReverseLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { reverseGeocode } from "../../services/geocoding.service.ts";
import { checkServiceCoverage } from "../../services/service-area.service.ts";
import { coordinatesQuery, reverseGeocodeQuery } from "./geo.schema.ts";

export const geoRoutes = Router();

/** Public endpoint checking whether coordinates fall within a supported delivery region. */
geoRoutes.get(
  "/check",
  geoCheckLimiter,
  validate({ query: coordinatesQuery }),
  (req, res) => {
    const query = req.validatedQuery as z.infer<typeof coordinatesQuery>;
    const coverage = checkServiceCoverage(query.lat, query.lng);
    res.json({
      lat: query.lat,
      lng: query.lng,
      supported: coverage.supported,
      region: coverage.region,
      message: coverage.message,
    });
  },
);

/**
 * Feeds the "use my current location" button and map pin movement: resolves city and address
 * alongside delivery coverage status so the client needs only one request.
 */
geoRoutes.get(
  "/reverse",
  geoReverseLimiter,
  validate({ query: reverseGeocodeQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof reverseGeocodeQuery>;
    const coverage = checkServiceCoverage(query.lat, query.lng);
    const result = await reverseGeocode(query.lat, query.lng);
    res.json({
      lat: query.lat,
      lng: query.lng,
      resolved: result !== null,
      city: result?.city ?? null,
      addressText: result?.addressText ?? null,
      supported: coverage.supported,
      region: coverage.region,
      coverageMessage: coverage.message,
    });
  },
);
