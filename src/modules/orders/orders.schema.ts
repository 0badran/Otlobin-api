import { z } from "zod";
import {
  CUSTOMER_DISPLAY_STATUSES,
  ORDER_ISSUE_TYPES,
  SUBSTITUTION_PREFERENCES,
} from "../../config/constants.ts";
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
  /**
   * The app's key for this checkout attempt. Send the same key on a retry and the order that was
   * already placed comes back instead of a second one. Omitting it keeps the old behaviour.
   */
  idempotencyKey: z.string().trim().min(8).max(100).optional(),
});

export const substitutionDecisionParams = z.object({
  id: z.coerce.number().int().positive(),
  substitutionId: z.coerce.number().int().positive(),
});

export const substitutionDecisionBody = z.object({
  action: z.enum(["substitute", "refund"]),
});

export const orderIdParam = idParamSchema();

export const listOrdersQuery = z.object({
  /** The id of the last order on the previous page. */
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  /**
   * The status the customer sees, not the internal one: asking for preparing_order must return the
   * orders that are ready for a driver, assigned, or being picked up.
   */
  status: z
    .enum([
      CUSTOMER_DISPLAY_STATUSES.AWAITING_STORES,
      CUSTOMER_DISPLAY_STATUSES.ACTION_REQUIRED,
      CUSTOMER_DISPLAY_STATUSES.PREPARING_ORDER,
      CUSTOMER_DISPLAY_STATUSES.OUT_FOR_DELIVERY,
      CUSTOMER_DISPLAY_STATUSES.DELIVERED,
      CUSTOMER_DISPLAY_STATUSES.RETURNING,
      CUSTOMER_DISPLAY_STATUSES.RETURNED,
      CUSTOMER_DISPLAY_STATUSES.CANCELLED,
    ])
    .optional(),
});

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
