import { z } from "zod";
import { itemNotesSchema, itemQuantitySchema } from "../../utils/validation.ts";

export const getCartQuery = z.object({
  addressId: z.coerce.number().int().positive().optional(),
});

export const addCartItemBody = z.object({
  variantId: z.number().int().positive(),
  quantity: itemQuantitySchema,
  notes: itemNotesSchema,
});

export const updateCartItemBody = z.object({
  quantity: itemQuantitySchema,
  notes: itemNotesSchema,
});

export const cartItemIdParam = z.object({
  itemId: z.coerce.number().int().positive(),
});
