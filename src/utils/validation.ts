import { z } from "zod";
import {
  CAIRO_TIMEZONE,
  EGYPT_GOVERNORATES,
  type EgyptGovernorateCode,
  UNIT_TYPES,
} from "../config/constants.ts";

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_NAIVE_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;
const ISO_OFFSET_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2})$/;

/**
 * Parses an ISO 8601 date or datetime string into a UTC Date, interpreting date-only
 * (`YYYY-MM-DD`) and offset-less datetimes in Africa/Cairo using Temporal (`disambiguation: "compatible"`,
 * which shifts spring-forward gaps like 2026-04-24 00:00 -> 01:00+03:00 and picks the earlier +03:00
 * offset on October fall-back repeats).
 */
export function parseCairoIsoDate(input: string): Date {
  const s = input.trim();
  if (ISO_DATE_ONLY_RE.test(s)) {
    const zdt = Temporal.PlainDate.from(s).toZonedDateTime(CAIRO_TIMEZONE);
    return new Date(zdt.epochMilliseconds);
  }
  if (ISO_NAIVE_DATETIME_RE.test(s)) {
    const zdt = Temporal.PlainDateTime.from(s).toZonedDateTime(CAIRO_TIMEZONE, {
      disambiguation: "compatible",
    });
    return new Date(zdt.epochMilliseconds);
  }
  if (ISO_OFFSET_DATETIME_RE.test(s)) {
    const instant = Temporal.Instant.from(s);
    return new Date(instant.epochMilliseconds);
  }
  throw new Error("Invalid ISO 8601 date or datetime");
}

/**
 * Whole years between a date-only birthdate and today on the Cairo calendar.
 * Date-only arithmetic, so no timezone or DST drift.
 */
export function ageFromBirthDate(birthDate: string): number {
  const birth = Temporal.PlainDate.from(birthDate);
  const today = Temporal.Now.plainDateISO(CAIRO_TIMEZONE);
  return today.since(birth, { largestUnit: "years" }).years;
}

export const MIN_DRIVER_AGE_YEARS = 16;
export const MAX_DRIVER_AGE_YEARS = 80;

/** A real calendar date, not in the future, implying an age a driver can plausibly have. */
export const birthDateSchema = z.string().refine((val) => {
  if (!ISO_DATE_ONLY_RE.test(val)) {
    return false;
  }
  let birth: Temporal.PlainDate;
  try {
    birth = Temporal.PlainDate.from(val);
  } catch {
    return false;
  }
  const age = ageFromBirthDate(val);
  if (birth.toString() !== val) {
    return false;
  }
  return age >= MIN_DRIVER_AGE_YEARS && age <= MAX_DRIVER_AGE_YEARS;
}, `Expected a real date of birth implying an age between ${MIN_DRIVER_AGE_YEARS} and ${MAX_DRIVER_AGE_YEARS}`);

export const cairoDateSchema = z.string().transform((val, ctx) => {
  try {
    return parseCairoIsoDate(val);
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "Expected valid ISO 8601 date or datetime",
    });
    return z.NEVER;
  }
});

export const egyptPhoneSchema = z
  .string()
  .trim()
  .regex(/^01[0125]\d{8}$/, "Invalid Egyptian mobile number");

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Invalid email address"))
  .refine((val) => val.length <= 160, "Email must be at most 160 characters");

export const passwordSchema = z.string().min(6).max(100);

const GOVERNORATE_CODES = EGYPT_GOVERNORATES.map((governorate) => governorate.code) as [
  EgyptGovernorateCode,
  ...EgyptGovernorateCode[],
];

export const egyptGovernorateSchema = z.enum(GOVERNORATE_CODES);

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
