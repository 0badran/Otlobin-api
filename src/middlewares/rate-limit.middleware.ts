import { rateLimit } from "express-rate-limit";
import { env } from "../config/env.ts";

const isTest = env.NODE_ENV === "test";

function createRateLimiter(windowMs: number, prodLimit: number, message: string) {
  return rateLimit({
    windowMs,
    limit: isTest ? 1000 : prodLimit,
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
  "Too many OTP requests, please try again shortly.",
);

export const authAttemptLimiter = createRateLimiter(
  15 * 60 * 1000,
  30,
  "Too many authentication attempts, please try again later.",
);

export const stopOtpVerifyLimiter = createRateLimiter(
  10 * 60 * 1000,
  20,
  "Too many verification attempts.",
);
