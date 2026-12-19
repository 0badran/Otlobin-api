import { z } from "zod";
import { ORDER_ISSUE_TYPES, SUBSTITUTION_PREFERENCES } from "../../config/constants.ts";
import { idParamSchema } from "../../utils/validation.ts";

export const checkoutBody = z.object({
  addressId: z.number().int().positive(),
  /**
   * The one question the customer answers at checkout about an item a store cannot supply. It is
   * stored on the order, so a shortage later never turns into the same question again.
   */
  substitutionPreference: z
    .enum([
      SUBSTITUTION_PREFERENCES.SUBSTITUTE,
      SUBSTITUTION_PREFERENCES.REFUND,
      SUBSTITUTION_PREFERENCES.ASK,
    ])
    .default(SUBSTITUTION_PREFERENCES.ASK),
});

export const substitutionDecisionParams = z.object({
  id: z.coerce.number().int().positive(),
  substitutionId: z.coerce.number().int().positive(),
});

export const substitutionDecisionBody = z.object({
  action: z.enum(["substitute", "refund"]),
});

export const orderIdParam = idParamSchema();

export const orderStopParams = z.object({
  id: z.coerce.number().int().positive(),
  stopId: z.coerce.number().int().positive(),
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
