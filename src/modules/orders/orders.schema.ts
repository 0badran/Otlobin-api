import { z } from "zod";
import { ORDER_ISSUE_TYPES } from "../../config/constants.ts";
import { idParamSchema, itemNotesSchema, itemQuantitySchema } from "../../utils/validation.ts";

export const checkoutBody = z.object({
  addressId: z.number().int().positive(),
});

export const orderIdParam = idParamSchema();

export const orderStopParams = z.object({
  id: z.coerce.number().int().positive(),
  stopId: z.coerce.number().int().positive(),
});

export const matchPreviewQuery = z.object({
  targetStoreId: z.coerce.number().int().positive(),
});

export const replaceStopBody = z.object({
  newStoreId: z.number().int().positive(),
  items: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        quantity: itemQuantitySchema,
        notes: itemNotesSchema,
      }),
    )
    .min(1),
});

export const rateOrderBody = z.object({
  driverRating: z.number().int().min(1).max(5).optional(),
  driverComment: z.string().trim().max(500).optional(),
  storeRatings: z
    .array(
      z.object({
        orderStopId: z.number().int().positive(),
        rating: z.number().int().min(1).max(5),
        comment: z.string().trim().max(500).optional(),
      }),
    )
    .optional(),
});

export const createIssueBody = z.object({
  orderStopId: z.coerce.number().int().positive().optional(),
  issueType: z.enum([
    ORDER_ISSUE_TYPES.MISSING_ITEM,
    ORDER_ISSUE_TYPES.DAMAGED,
    ORDER_ISSUE_TYPES.EXPIRED,
    ORDER_ISSUE_TYPES.WRONG_ITEM,
  ]),
  description: z.string().trim().min(5).max(1000),
});
