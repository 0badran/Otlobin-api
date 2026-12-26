import { z } from "zod";
import {
  DELIVERY_FAILURE_REASONS,
  DISCOUNT_TYPES,
  MANUAL_STORE_OVERRIDES,
  STOP_STATUSES,
  UNIT_TYPES,
} from "../../config/constants.ts";
import { forbidden } from "../../utils/errors.ts";
import {
  barcodeSchema,
  cairoDateSchema,
  egyptPhoneSchema,
  emailSchema,
  idParamSchema,
  latSchema,
  lngSchema,
  numericInput,
  otpCodeSchema,
  passwordSchema,
  positiveIntIdSchema,
  timeSlotSchema,
  unitTypeSchema,
} from "../../utils/validation.ts";

export function getStoreId(req: Express.Request): number {
  if (!req.user?.storeId) {
    throw forbidden("User is not assigned to any store", "NO_STORE_ASSIGNED");
  }
  return req.user.storeId;
}

export const statusBody = z.object({
  manualOverride: z.enum([
    MANUAL_STORE_OVERRIDES.AUTO,
    MANUAL_STORE_OVERRIDES.FORCE_OPEN,
    MANUAL_STORE_OVERRIDES.FORCE_CLOSED,
  ]),
});

export const workingHoursBody = z.object({
  hours: z
    .array(
      z.object({
        dayOfWeek: numericInput(z.coerce.number().int().min(0).max(6)),
        openTime: timeSlotSchema,
        closeTime: timeSlotSchema,
        isClosedDay: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(7),
});

export const subCategoryBody = z.object({
  name: z.string().trim().min(1).max(120),
  sortOrder: z.number().int().default(0),
});

export const updateSubCategoryBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    sortOrder: z.number().int().optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.sortOrder !== undefined ||
      data.isActive !== undefined,
    { message: "Nothing to update" },
  );

/** Same shape and rules as the driver and shipping company password change. */
export const storePasswordBody = z.object({
  currentPassword: z.string().min(1).max(100),
  newPassword: passwordSchema,
});

/** Public request submitted by a store owner asking to join the platform. */
export const storeJoinRequestBody = z.object({
  categoryId: z.number().int().positive(),
  name: z.string().trim().min(2).max(160),
  phone: egyptPhoneSchema,
  email: emailSchema.optional(),
  addressText: z.string().trim().min(2).max(255).optional(),
  lat: latSchema,
  lng: lngSchema,
  ownerName: z.string().trim().min(2).max(120).optional(),
  ownerPhone: egyptPhoneSchema,
  ownerPassword: passwordSchema.optional(),
  notes: z.string().trim().max(500).optional(),
});

export const variantInput = z.object({
  label: z.string().trim().min(1).max(80),
  unitType: unitTypeSchema,
  pricePiasters: z.number().int().positive(),
  discountType: z
    .enum([DISCOUNT_TYPES.NONE, DISCOUNT_TYPES.PERCENTAGE, DISCOUNT_TYPES.FIXED])
    .default(DISCOUNT_TYPES.NONE),
  discountValue: z.number().int().min(0).default(0),
  discountEndsAt: z.coerce.date().nullable().optional(),
  isAvailable: z.boolean().default(true),
  masterVariantId: z.number().int().positive().nullable().optional(),
});

const EXISTING_PRODUCT_IMAGE_URL_RE = /^\/uploads\/products\/[a-zA-Z0-9_-]+\.webp$/;

export const createProductBody = z.object({
  masterProductId: z.number().int().positive().nullable().optional(),
  subCategoryId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(200),
  description: z.string().trim().max(1000).nullable().optional(),
  unitType: unitTypeSchema.default(UNIT_TYPES.PIECE),
  barcode: barcodeSchema.nullable().optional(),
  existingImageUrl: z
    .string()
    .trim()
    .regex(EXISTING_PRODUCT_IMAGE_URL_RE, "Invalid existing product image URL")
    .nullable()
    .optional(),
  isAvailable: z.boolean().default(true),
  maxQtyPerOrder: z.number().int().positive().nullable().optional(),
  variants: z.array(variantInput).min(1),
});

export const updateProductBody = z.object({
  subCategoryId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(200).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  isAvailable: z.boolean().optional(),
  maxQtyPerOrder: z.number().int().positive().nullable().optional(),
});

export const updateVariantBody = variantInput.partial();

export const masterSearchQuery = z.object({
  q: z.string().trim().optional(),
  categoryId: positiveIntIdSchema.optional(),
});

export const storeIdParam = idParamSchema();
export const stopIdParam = z.object({ stopId: positiveIntIdSchema });

export const otpBody = z.object({
  code: otpCodeSchema(4, "يجب أن يتكون الرمز من 4 أرقام"),
});

/**
 * One item a store cannot supply, with the similar item it offers in its place. The price is never
 * sent: the platform reads it from the store's own catalogue.
 */
export const unavailableItemInput = z.object({
  orderItemId: z.number().int().positive(),
  substituteVariantId: z.number().int().positive().optional(),
});

/**
 * The store's answer, in one call: everything is fine when the list is empty, and the listed items
 * are the ones it cannot supply. Half or more of the stop's value in that list turns the answer into
 * a rejection instead of a partial acceptance.
 */
export const acceptStopBody = z
  .object({
    unavailableItems: z.array(unavailableItemInput).max(100).default([]),
  })
  // A store that sends no body at all is accepting in full, which is the common answer.
  .default({ unavailableItems: [] });

export const shortageBody = z.object({
  unavailableItems: z.array(unavailableItemInput).min(1).max(100),
});

export const reasonBody = z.object({
  reason: z.string().trim().min(2).max(500).optional(),
});

export const storeReturnsQuerySchema = z
  .object({
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
    driverId: positiveIntIdSchema.optional(),
    reason: z
      .enum([
        DELIVERY_FAILURE_REASONS.CUSTOMER_REFUSED,
        DELIVERY_FAILURE_REASONS.CUSTOMER_NO_ANSWER,
        DELIVERY_FAILURE_REASONS.DRIVER_ISSUE,
        DELIVERY_FAILURE_REASONS.STORE_ISSUE,
        DELIVERY_FAILURE_REASONS.OTHER,
      ])
      .optional(),
    status: z.enum([STOP_STATUSES.RETURNING, STOP_STATUSES.RETURNED]).optional(),
  })
  .refine(
    (data) => !data.from || !data.to || data.from.getTime() < data.to.getTime(),
    { message: "'from' must be strictly before 'to'", path: ["to"] },
  );
