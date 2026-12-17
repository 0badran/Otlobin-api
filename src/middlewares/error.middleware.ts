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

  logger.error({ err }, "Unhandled server error");
  res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected error occurred",
    },
  });
}
