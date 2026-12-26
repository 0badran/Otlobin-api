import { rateLimit } from "express-rate-limit";

function createRateLimiter(windowMs: number, prodLimit: number, message: string) {
  return rateLimit({
    windowMs,
    limit: prodLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message,
      },
    },
  });
}

export const otpSendLimiter = createRateLimiter(
  5 * 60 * 1000,
  10,
  "تم إرسال عدد كبير من رموز التحقق، يرجى المحاولة بعد قليل.",
);

export const authAttemptLimiter = createRateLimiter(
  15 * 60 * 1000,
  30,
  "عدد محاولات تسجيل الدخول كبير جداً، يرجى المحاولة لاحقاً.",
);

export const stopOtpVerifyLimiter = createRateLimiter(
  10 * 60 * 1000,
  20,
  "عدد محاولات التحقق كبير جداً، يرجى المحاولة لاحقاً.",
);

export const geoCheckLimiter = createRateLimiter(
  60 * 1000,
  120,
  "تم إرسال عدد كبير من طلبات فحص الموقع، يرجى المحاولة بعد قليل.",
);

export const geoReverseLimiter = createRateLimiter(
  60 * 1000,
  60,
  "تم إرسال عدد كبير من طلبات تحديد العنوان، يرجى المحاولة بعد قليل.",
);
