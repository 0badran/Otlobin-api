import { z } from "zod";
import { latSchema, lngSchema } from "../../utils/validation.ts";

export const coordinatesQuery = z.object({
  lat: latSchema,
  lng: lngSchema,
});

export const reverseGeocodeQuery = coordinatesQuery;
