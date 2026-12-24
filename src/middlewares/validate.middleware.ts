import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";
import { badRequest } from "../utils/errors.ts";

export interface ValidationSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validates request body, query, and/or route params using Zod schemas.
 */
export function validate(schemas: ValidationSchemas) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (schemas.params) {
      const parsed = schemas.params.safeParse(req.params);
      if (!parsed.success) {
        throw badRequest("البيانات المدخلة غير صحيحة", "VALIDATION_ERROR", parsed.error.flatten());
      }
      req.params = parsed.data as Record<string, string>;
    }
    if (schemas.query) {
      const parsed = schemas.query.safeParse(req.query);
      if (!parsed.success) {
        throw badRequest("البيانات المدخلة غير صحيحة", "VALIDATION_ERROR", parsed.error.flatten());
      }
      req.validatedQuery = parsed.data;
    }
    if (schemas.body) {
      const parsed = schemas.body.safeParse(req.body);
      if (!parsed.success) {
        throw badRequest("البيانات المدخلة غير صحيحة", "VALIDATION_ERROR", parsed.error.flatten());
      }
      req.body = parsed.data;
    }
    next();
  };
}

declare global {
  namespace Express {
    interface Request {
      validatedQuery?: unknown;
    }
  }
}
