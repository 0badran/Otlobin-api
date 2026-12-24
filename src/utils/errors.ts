/**
 * Application error carrying an HTTP status code, machine-readable code, and optional details.
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, code = "BAD_REQUEST", details?: unknown): AppError {
  return new AppError(400, code, message, details);
}

export function unauthorized(message = "يرجى تسجيل الدخول للمتابعة", code = "UNAUTHORIZED"): AppError {
  return new AppError(401, code, message);
}

export function forbidden(message = "ليس لديك صلاحية للقيام بهذا الإجراء", code = "FORBIDDEN"): AppError {
  return new AppError(403, code, message);
}

export function notFound(message = "العنصر المطلوب غير موجود", code = "NOT_FOUND"): AppError {
  return new AppError(404, code, message);
}

export function conflict(message: string, code = "CONFLICT", details?: unknown): AppError {
  return new AppError(409, code, message, details);
}

export function serviceUnavailable(
  message = "الخدمة غير متاحة مؤقتاً، يرجى المحاولة لاحقاً",
  code = "SERVICE_UNAVAILABLE",
): AppError {
  return new AppError(503, code, message);
}
