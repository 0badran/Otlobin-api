import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { logger } from "../services/notification.service.ts";
import { AppError } from "../utils/errors.ts";

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: "ROUTE_NOT_FOUND",
      message: "Endpoint not found",
    },
  });
}

function extractPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === "string") {
    return record.code;
  }
  if (typeof record.cause?.code === "string") {
    return record.cause.code;
  }
  return undefined;
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    res.status(400).json({
      error: {
        code: "UPLOAD_ERROR",
        message: err.code === "LIMIT_FILE_SIZE" ? "Image exceeds 5MB limit" : err.message,
      },
    });
    return;
  }

  const pgCode = extractPgErrorCode(err);
  if (pgCode === "23P01") {
    res.status(409).json({
      error: {
        code: "SETTLEMENT_PERIOD_OVERLAP",
        message: "Settlement period overlaps an existing settlement",
      },
    });
    return;
  }
  if (pgCode === "23505") {
    res.status(409).json({
      error: {
        code: "DUPLICATE_RESOURCE",
        message: "Resource already exists",
      },
    });
    return;
  }
  if (pgCode === "23514") {
    res.status(400).json({
      error: {
        code: "CONSTRAINT_VIOLATION",
        message: "Request violates a database constraint",
      },
    });
    return;
  }

  logger.error({ err }, "Unhandled server error");
  res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected error occurred",
    },
  });
}
