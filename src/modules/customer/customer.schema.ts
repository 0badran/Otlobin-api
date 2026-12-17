import { z } from "zod";
import { idParamSchema, latSchema, lngSchema } from "../../utils/validation.ts";

export const addressBody = z.object({
  areaId: z.number().int().positive(),
  label: z.string().trim().min(1).max(60),
  street: z.string().trim().min(2).max(255),
  building: z.string().trim().max(60).optional(),
  floor: z.string().trim().max(20).optional(),
  apartment: z.string().trim().max(20).optional(),
  landmark: z.string().trim().max(255).optional(),
  lat: latSchema,
  lng: lngSchema,
  isDefault: z.boolean().optional().default(false),
});

export const addressPatchBody = addressBody.partial();

export const customerIdParam = idParamSchema();

export const listStoresQuery = z.object({
  categoryId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().optional(),
  openOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export const storeProductsQuery = z.object({
  subCategoryId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().optional(),
});

export const globalSearchQuery = z.object({
  q: z.string().trim().min(1),
  categoryId: z.coerce.number().int().positive().optional(),
});
