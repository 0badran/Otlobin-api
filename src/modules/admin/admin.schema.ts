import { z } from "zod";
import {
  DELIVERY_FAILURE_REASONS,
  ORDER_ISSUE_STATUSES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  STORE_JOIN_REQUEST_STATUSES,
  UNIT_TYPES,
  VEHICLE_TYPES,
} from "../../config/constants.ts";
import {
  cairoDateSchema,
  egyptPhoneSchema,
  emailSchema,
  idParamSchema,
  latSchema,
  lngSchema,
  passwordSchema,
  unitTypeSchema,
} from "../../utils/validation.ts";

export const adminIdParam = idParamSchema();

export const storeReliabilityQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const settingsPatchBody = z.object({
  minOrderEnabled: z.boolean().optional(),
  minOrderAmountPiasters: z.number().int().positive().nullable().optional(),
  maxOrderEnabled: z.boolean().optional(),
  maxOrderAmountPiasters: z.number().int().positive().nullable().optional(),
  extraStoreFeePiasters: z.number().int().min(0).optional(),
  maxStoresPerOrder: z.number().int().min(1).max(10).optional(),
  fallbackCommissionBps: z.number().int().min(0).max(5000).optional(),
  storeSlaMinutes: z.number().int().min(1).max(30).optional(),
  storeReplacementAttempts: z.number().int().min(0).max(5).optional(),
  driverPickupNudgeMinutes: z.number().int().min(1).max(180).optional(),
  geofenceSoftMeters: z.number().int().min(20).max(2000).optional(),
  geofenceHardMeters: z.number().int().min(200).max(20000).optional(),
  autoBanFailedCodThreshold: z.number().int().min(1).max(10).optional(),
  showDeliveryFeeBeforeCart: z.boolean().optional(),
  baseDeliveryMinutes: z.number().int().min(1).max(300).optional(),
  extraStopDeliveryMinutes: z.number().int().min(0).max(180).optional(),
  deliveryTimeBufferMinutes: z.number().int().min(0).max(120).optional(),
  maxStoreDistanceKm: z.number().positive().max(500).nullable().optional(),
  archivedProductRetentionDays: z.number().int().min(1).max(365).optional(),
  supportPhone: z.string().trim().max(20).nullable().optional(),
  supportWhatsapp: z.string().trim().max(20).nullable().optional(),
  supportEmail: z
    .string()
    .trim()
    .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "Enter a valid email address")
    .max(160)
    .nullable()
    .optional(),
  termsUrl: z
    .string()
    .trim()
    .regex(/^https?:\/\//, "The link must start with http:// or https://")
    .max(500)
    .nullable()
    .optional(),
});

export const categoryBody = z.object({
  slug: z.string().trim().min(2).max(60),
  nameAr: z.string().trim().min(2).max(120),
  nameEn: z.string().trim().min(2).max(120),
  iconUrl: z.string().trim().nullable().optional(),
  defaultCommissionBps: z.number().int().min(0).max(5000).default(1000),
  allowMultiStop: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  isActive: z.boolean().default(true),
});

export const zoneBody = z.object({
  nameAr: z.string().trim().min(2).max(120),
  nameEn: z.string().trim().min(2).max(120),
  baseDeliveryFeePiasters: z.number().int().min(0),
  extraStoreFeePiastersOverride: z.number().int().min(0).nullable().optional(),
  isActive: z.boolean().default(true),
});

export const areaBody = z.object({
  deliveryZoneId: z.number().int().positive(),
  nameAr: z.string().trim().min(2).max(120),
  nameEn: z.string().trim().min(2).max(120),
  isActive: z.boolean().default(true),
});

export const masterProductBody = z.object({
  categoryId: z.number().int().positive(),
  barcode: z.string().trim().max(64).nullable().optional(),
  nameAr: z.string().trim().min(2).max(200),
  nameEn: z.string().trim().max(200).nullable().optional(),
  brand: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  unitType: unitTypeSchema.default(UNIT_TYPES.PIECE),
  imageUrl: z.string().trim().nullable().optional(),
  variants: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(80),
        unitType: unitTypeSchema.default(UNIT_TYPES.PIECE),
      }),
    )
    .optional()
    .default([]),
});

export const approveMasterBody = z.object({ nameAr: z.string().trim().min(2).optional() });

/**
 * An admin fixing a draft before approving it. Every field is optional; only the ones sent are
 * compared, and the differences are what the submitting store is told about.
 */
export const patchMasterBody = z.object({
  categoryId: z.number().int().positive().optional(),
  barcode: z.string().trim().max(64).nullable().optional(),
  nameAr: z.string().trim().min(2).max(200).optional(),
  nameEn: z.string().trim().max(200).nullable().optional(),
  brand: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  unitType: unitTypeSchema.optional(),
  imageUrl: z.string().trim().nullable().optional(),
});

export const rejectMasterBody = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const mergeMasterBody = z.object({
  intoMasterProductId: z.number().int().positive(),
});
export const importMasterBody = z.object({ items: z.array(masterProductBody).min(1).max(500) });
export const promoteMasterBody = z
  .object({
    nameAr: z.string().trim().min(2).max(200).optional(),
    barcode: z.string().trim().max(64).nullable().optional(),
  })
  .optional();

export const createStoreBody = z.object({
  categoryId: z.number().int().positive(),
  name: z.string().trim().min(2).max(160),
  phone: egyptPhoneSchema,
  email: emailSchema.optional(),
  addressText: z.string().trim().min(2).max(255).optional(),
  lat: latSchema,
  lng: lngSchema,
  isApproved: z.boolean().default(true),
  commissionBpsOverride: z.number().int().min(0).max(5000).nullable().optional(),
  ownerName: z.string().trim().min(2).max(120).optional(),
  ownerPhone: egyptPhoneSchema,
  ownerPassword: passwordSchema.optional(),
});

export const updateStoreAdminBody = z.object({
  email: emailSchema.nullable().optional(),
  isApproved: z.boolean().optional(),
  commissionBpsOverride: z.number().int().min(0).max(5000).nullable().optional(),
});

export const storeJoinRequestListQuery = z.object({
  status: z
    .enum([
      STORE_JOIN_REQUEST_STATUSES.PENDING,
      STORE_JOIN_REQUEST_STATUSES.APPROVED,
      STORE_JOIN_REQUEST_STATUSES.REJECTED,
    ])
    .optional(),
});

export const approveStoreJoinRequestBody = z
  .object({
    commissionBpsOverride: z.number().int().min(0).max(5000).nullable().optional(),
  })
  .default({});

export const rejectStoreJoinRequestBody = z.object({
  reason: z.string().trim().min(2).max(500),
});

export const productCommissionBody = z.object({
  commissionBpsOverride: z.number().int().min(0).max(5000).nullable(),
});

export const bannerPatchBody = z.object({
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const productFeaturedBody = z.object({
  isFeatured: z.boolean(),
  featuredSortOrder: z.number().int().optional(),
  featuredLabel: z.string().trim().min(1).max(60).nullable().optional(),
});

export const reassignDriverBody = z.object({ newDriverId: z.number().int().positive() });

const settlementRangeBase = z.object({
  from: cairoDateSchema,
  to: cairoDateSchema,
});

export const settlementRangeQuery = settlementRangeBase.refine(
  (data) => data.from.getTime() < data.to.getTime(),
  { message: "'from' must be strictly before 'to'", path: ["to"] },
);

export const adminClaimListQuery = z.object({
  status: z.enum(["pending", "accepted", "rejected"]).optional(),
  companyId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

/** The admin says why the money did not arrive, and the company reads it before resubmitting. */
export const rejectClaimBody = z.object({
  reason: z.string().trim().min(3).max(300),
});

export const updateIssueBody = z.object({
  status: z.enum([
    ORDER_ISSUE_STATUSES.OPEN,
    ORDER_ISSUE_STATUSES.UNDER_REVIEW,
    ORDER_ISSUE_STATUSES.RESOLVED,
    ORDER_ISSUE_STATUSES.REJECTED,
  ]),
  adminNote: z.string().trim().max(1000).optional(),
  /** What the customer is told. Sending it stamps repliedAt. */
  adminReply: z.string().trim().max(1000).optional(),
});

export const banCustomerBody = z.object({
  isBanned: z.boolean(),
  reason: z.string().trim().max(500).optional(),
  resetFailedCodCount: z.boolean().optional().default(false),
});

export const codBlockBody = z.object({ isCodBlocked: z.boolean() });

/**
 * The admin order list. Every status is allowed, cancelled included, and the company filter is the
 * company the driver belongs to, which is also the company name shown on the row.
 */
export const adminOrdersQuerySchema = z
  .object({
    status: z
      .enum([
        PARENT_ORDER_STATUSES.AWAITING_STORES,
        PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
        PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
        PARENT_ORDER_STATUSES.IN_PICKUP,
        PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
        PARENT_ORDER_STATUSES.DELIVERED,
        PARENT_ORDER_STATUSES.RETURNING,
        PARENT_ORDER_STATUSES.RETURNED,
        PARENT_ORDER_STATUSES.CANCELLED,
      ])
      .optional(),
    companyId: z.coerce.number().int().positive().optional(),
    driverId: z.coerce.number().int().positive().optional(),
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .refine((data) => !data.from || !data.to || data.from.getTime() < data.to.getTime(), {
    message: "'from' must be strictly before 'to'",
    path: ["to"],
  });

export const returnsQuerySchema = z
  .object({
    from: cairoDateSchema.optional(),
    to: cairoDateSchema.optional(),
    storeId: z.coerce.number().int().positive().optional(),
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
