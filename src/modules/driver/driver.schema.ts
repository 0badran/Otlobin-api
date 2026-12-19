import { z } from "zod";
import { DELIVERY_FAILURE_REASONS } from "../../config/constants.ts";
import {
  birthDateSchema,
  latSchema,
  lngSchema,
  passwordSchema,
} from "../../utils/validation.ts";

export const parentOrderIdParam = z.object({
  parentOrderId: z.coerce.number().int().positive(),
});

export const driverStopIdParam = z.object({
  stopId: z.coerce.number().int().positive(),
});

export const driverAvailabilityBody = z.object({
  isAvailable: z.boolean(),
});

export const driverLocationBody = z.object({
  lat: latSchema,
  lng: lngSchema,
});

/** Optional profile fields a driver maintains themselves. */
export const driverProfileBody = z.object({
  birthDate: birthDateSchema.nullable().optional(),
});

export const driverPasswordBody = z.object({
  currentPassword: z.string().min(1).max(100),
  newPassword: passwordSchema,
});

export const failDeliveryBody = z.object({
  reason: z.enum([
    DELIVERY_FAILURE_REASONS.CUSTOMER_REFUSED,
    DELIVERY_FAILURE_REASONS.CUSTOMER_NO_ANSWER,
    DELIVERY_FAILURE_REASONS.DRIVER_ISSUE,
    DELIVERY_FAILURE_REASONS.STORE_ISSUE,
    DELIVERY_FAILURE_REASONS.OTHER,
  ]),
  deliveryFeePaidByCustomer: z.boolean(),
  note: z.string().trim().max(500).optional(),
});
