import { z } from "zod";
import { itemNotesSchema, itemQuantitySchema, positiveIntIdSchema } from "../../utils/validation.ts";

export const getCartQuery = z.object({
  addressId: positiveIntIdSchema.optional(),
});

export const addCartItemBody = z.object({
  variantId: positiveIntIdSchema,
  quantity: itemQuantitySchema,
  notes: itemNotesSchema,
});

export const updateCartItemBody = z.object({
  quantity: itemQuantitySchema,
  notes: itemNotesSchema,
});

export const cartItemIdParam = z.object({
  itemId: positiveIntIdSchema,
});
