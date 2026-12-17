import { z } from "zod";
import { UNIT_TYPES } from "../config/constants.ts";

export const egyptPhoneSchema = z
  .string()
  .trim()
  .regex(/^01[0125]\d{8}$/, "Invalid Egyptian mobile number");

export const passwordSchema = z.string().min(6).max(100);

export const positiveIntIdSchema = z.coerce.number().int().positive();

export function idParamSchema() {
  return z.object({ id: positiveIntIdSchema });
}

export const unitTypeSchema = z.enum([
  UNIT_TYPES.PIECE,
  UNIT_TYPES.KG,
  UNIT_TYPES.GRAM,
  UNIT_TYPES.PACK,
  UNIT_TYPES.AMOUNT_PACK,
]);

export const latSchema = z.number().min(-90).max(90);
export const lngSchema = z.number().min(-180).max(180);

export const itemQuantitySchema = z.number().int().min(1).max(100);
export const itemNotesSchema = z.string().trim().max(300).optional();
