import { z } from "zod";
import { PARENT_ORDER_STATUSES, VEHICLE_TYPES } from "../../config/constants.ts";
import {
  cairoDateSchema,
  egyptGovernorateSchema,
  egyptPhoneSchema,
  idParamSchema,
  passwordSchema,
} from "../../utils/validation.ts";

export const companyIdParam = idParamSchema();

/**
 * Name and phone are the only required fields. The account is created with the phone number as its
 * initial password; the driver changes it from their own profile.
 */
/**
 * Partial address update from the company's own profile. Send only what changed; an explicit null
 * clears a field (that is how the form's "clear" and a location lookup the admin rejects work).
 */
export const updateCompanyAddressBody = z
  .object({
    governorate: egyptGovernorateSchema.nullable().optional(),
    city: z.string().trim().min(2).max(120).nullable().optional(),
    addressText: z.string().trim().min(2).max(255).nullable().optional(),
    lat: z.coerce.number().min(-90).max(90).nullable().optional(),
    lng: z.coerce.number().min(-180).max(180).nullable().optional(),
  })
  .refine(
    (data) =>
      data.governorate !== undefined ||
      data.city !== undefined ||
      data.addressText !== undefined ||
      data.lat !== undefined ||
      data.lng !== undefined,
    { message: "Nothing to update" },
  );

export const createCompanyDriverBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone: egyptPhoneSchema,
  vehicleType: z
    .enum([VEHICLE_TYPES.BICYCLE, VEHICLE_TYPES.MOTORCYCLE, VEHICLE_TYPES.CAR])
    .default(VEHICLE_TYPES.MOTORCYCLE),
});

/**
 * The company runs its own staff: whether a driver is on duty (isAvailable) is its call, not the
 * driver's, alongside deactivating him and setting his vehicle.
 */
export const updateCompanyDriverBody = z
  .object({
    isActive: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
    vehicleType: z
      .enum([VEHICLE_TYPES.BICYCLE, VEHICLE_TYPES.MOTORCYCLE, VEHICLE_TYPES.CAR])
      .optional(),
  })
  .refine(
    (data) =>
      data.isActive !== undefined ||
      data.isAvailable !== undefined ||
      data.vehicleType !== undefined,
    { message: "Nothing to update" },
  );

/** Same shape and rules as the driver's password change. */
export const companyPasswordBody = z.object({
  currentPassword: z.string().min(1).max(100),
  newPassword: passwordSchema,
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
    /** Narrows the list to one driver's orders, for the driver page. */
    driverId: z.coerce.number().int().positive().optional(),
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

/**
 * Admin creates the company account. Phone is mandatory; the password may be left out, in which
 * case the account starts on its phone number exactly like a driver account, and
 * `hasDefaultPassword` comes back true. The address block is optional: governorate, city and the
 * free-text address are what the form shows after a "use my current location" lookup, and lat/lng
 * are the pin itself, sent together or not at all.
 */
export const createShippingCompanyBody = z
  .object({
    name: z.string().trim().min(2).max(120),
    companyName: z.string().trim().min(2).max(160),
    phone: egyptPhoneSchema,
    password: passwordSchema.optional(),
    governorate: egyptGovernorateSchema.optional(),
    city: z.string().trim().min(2).max(120).optional(),
    addressText: z.string().trim().min(2).max(255).optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  })
  .refine((data) => (data.lat === undefined) === (data.lng === undefined), {
    message: "lat and lng must be sent together",
    path: ["lng"],
  });

/**
 * A company declares it paid the platform what it owes. The amount, the rows it covers and the
 * period are all derived from the ledger by the server, so the only thing the client can send is
 * its own reference for the transfer.
 */
export const submitCommissionClaimBody = z.object({
  referenceNote: z.string().trim().max(200).optional(),
});

export const commissionClaimListQuerySchema = z.object({
  status: z.enum(["pending", "accepted", "rejected"]).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/**
 * The assignment picker asks for available=true so it cannot offer a driver who is off duty. The
 * full list, including everyone on the drivers page, is the default.
 */
export const companyDriversQuerySchema = z.object({
  available: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
