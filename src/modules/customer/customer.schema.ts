import { z } from "zod";
import {
  egyptPhoneSchema,
  emailSchema,
  idParamSchema,
  latSchema,
  lngSchema,
} from "../../utils/validation.ts";

export const addressBody = z.object({
  areaId: z.number().int().positive(),
  label: z.string().trim().min(1).max(60),
  street: z.string().trim().min(2).max(255),
  building: z.string().trim().max(60).optional(),
  floor: z.string().trim().max(20).optional(),
  apartment: z.string().trim().max(20).optional(),
  landmark: z.string().trim().max(255).optional(),
  phone: egyptPhoneSchema,
  secondaryPhone: egyptPhoneSchema.nullable().optional(),
  lat: latSchema,
  lng: lngSchema,
  isDefault: z.boolean().optional().default(false),
});

export const addressPatchBody = addressBody.partial();

export const customerIdParam = idParamSchema();

export const listStoresQuery = z
  .object({
    categoryId: z.coerce.number().int().positive().optional(),
    search: z.string().trim().optional(),
    openOnly: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => v === "true"),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  })
  .refine((d) => (d.lat === undefined) === (d.lng === undefined), {
    message: "يجب إرسال خط العرض وخط الطول معاً",
    path: ["lng"],
  });

export const homeQuery = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    storesLimit: z.coerce.number().int().min(1).max(50).default(10),
    featuredLimit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .refine((d) => (d.lat === undefined) === (d.lng === undefined), {
    message: "يجب إرسال خط العرض وخط الطول معاً",
    path: ["lng"],
  });

export const optionalCoordsQuery = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  })
  .refine((d) => (d.lat === undefined) === (d.lng === undefined), {
    message: "يجب إرسال خط العرض وخط الطول معاً",
    path: ["lng"],
  });

export const storeProductsQuery = z
  .object({
    subCategoryId: z.coerce.number().int().positive().optional(),
    search: z.string().trim().optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  })
  .refine((d) => (d.lat === undefined) === (d.lng === undefined), {
    message: "يجب إرسال خط العرض وخط الطول معاً",
    path: ["lng"],
  });

export const globalSearchQuery = z.object({
  q: z.string().trim().min(1),
  categoryId: z.coerce.number().int().positive().optional(),
});

export const customerProfilePatchBody = z.object({
  name: z.string().trim().min(2).max(120),
});

export const emailChangeRequestBody = z.object({
  email: emailSchema,
});

export const emailChangeVerifyBody = z.object({
  email: emailSchema,
  code: z.string().trim().regex(/^\d{6}$/, "يجب أن يتكون الرمز من 6 أرقام"),
});

export const closeAccountBody = z.object({
  password: z.string().min(1).max(100).optional(),
});
