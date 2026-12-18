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
  cairoDateSchema,
  egyptPhoneSchema,
  idParamSchema,
  passwordSchema,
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
        dayOfWeek: z.number().int().min(0).max(6),
        openTime: z.string().regex(/^\d{2}:\d{2}$/),
        closeTime: z.string().regex(/^\d{2}:\d{2}$/),
        isClosedDay: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(7),
});

export const createStaffBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone: egyptPhoneSchema,
  password: passwordSchema,
});

export const subCategoryBody = z.object({
  nameAr: z.string().trim().min(1).max(120),
  sortOrder: z.number().int().default(0),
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

export const createProductBody = z.object({
  masterProductId: z.number().int().positive().nullable().optional(),
  subCategoryId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(200),
  description: z.string().trim().max(1000).nullable().optional(),
  unitType: unitTypeSchema.default(UNIT_TYPES.PIECE),
  barcode: z.string().trim().max(64).nullable().optional(),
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
  categoryId: z.coerce.number().int().positive().optional(),
});

export const storeIdParam = idParamSchema();
export const stopIdParam = z.object({ stopId: z.coerce.number().int().positive() });

export const otpBody = z.object({
  code: z.string().trim().regex(/^\d{4}$/, "Code must be 4 digits"),
});

export const shortageBody = z.object({
  unavailableOrderItemIds: z.array(z.number().int().positive()).min(1),
});

export const reasonBody = z.object({
  reason: z.string().trim().min(2).max(500).optional(),
});

export const storeReturnsQuerySchema = z
  .object({
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
    driverId: z.coerce.number().int().positive().optional(),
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
