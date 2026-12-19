import { z } from "zod";
import { PARENT_ORDER_STATUSES, VEHICLE_TYPES } from "../../config/constants.ts";
import { cairoDateSchema, egyptPhoneSchema, idParamSchema, passwordSchema } from "../../utils/validation.ts";

export const companyIdParam = idParamSchema();

/**
 * Name and phone are the only required fields. The account is created with the phone number as its
 * initial password; the driver changes it from their own profile.
 */
export const createCompanyDriverBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone: egyptPhoneSchema,
  vehicleType: z
    .enum([VEHICLE_TYPES.BICYCLE, VEHICLE_TYPES.MOTORCYCLE, VEHICLE_TYPES.CAR])
    .default(VEHICLE_TYPES.MOTORCYCLE),
});

export const updateCompanyDriverBody = z
  .object({
    isActive: z.boolean().optional(),
    vehicleType: z
      .enum([VEHICLE_TYPES.BICYCLE, VEHICLE_TYPES.MOTORCYCLE, VEHICLE_TYPES.CAR])
      .optional(),
  })
  .refine((data) => data.isActive !== undefined || data.vehicleType !== undefined, {
    message: "Nothing to update",
  });

export const assignDriverBody = z.object({
  driverId: z.coerce.number().int().positive(),
});

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const availableOrdersQuerySchema = pageSchema;

export const companyOrdersQuerySchema = pageSchema
  .extend({
    status: z
      .enum([
        PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
        PARENT_ORDER_STATUSES.IN_PICKUP,
        PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
        PARENT_ORDER_STATUSES.DELIVERED,
        PARENT_ORDER_STATUSES.RETURNING,
        PARENT_ORDER_STATUSES.RETURNED,
        PARENT_ORDER_STATUSES.CANCELLED,
      ])
      .optional(),
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
  })
  .refine((data) => !data.from || !data.to || data.from.getTime() < data.to.getTime(), {
    message: "'from' must be strictly before 'to'",
    path: ["to"],
  });

export const companyStatsQuerySchema = z
  .object({
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
  })
  .refine((data) => !data.from || !data.to || data.from.getTime() < data.to.getTime(), {
    message: "'from' must be strictly before 'to'",
    path: ["to"],
  });

export const createShippingCompanyBody = z.object({
  name: z.string().trim().min(2).max(120),
  companyName: z.string().trim().min(2).max(160),
  phone: egyptPhoneSchema,
  password: passwordSchema,
});
