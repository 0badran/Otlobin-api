import { z } from "zod";
import { DEVICE_PLATFORMS } from "../../config/constants.ts";
import { egyptPhoneSchema, emailSchema, passwordSchema } from "../../utils/validation.ts";

export const phoneSchema = egyptPhoneSchema;

export const sendOtpBody = z.object({
  email: emailSchema,
});

export const verifyOtpBody = z.object({
  email: emailSchema,
  code: z.string().trim().regex(/^\d{6}$/, "OTP must be 6 digits"),
  name: z.string().trim().min(2).max(120).optional(),
  deviceLabel: z.string().trim().max(120).optional(),
});

export const googleLoginBody = z.object({
  idToken: z.string().min(20),
  deviceLabel: z.string().trim().max(120).optional(),
});

export const appleLoginBody = z.object({
  identityToken: z.string().min(20),
  /** Apple sends the user's name only on the very first authorization via the client SDK. */
  name: z.string().trim().min(1).max(120).optional(),
  nonce: z.string().min(1).max(255).optional(),
  deviceLabel: z.string().trim().max(120).optional(),
});

export const staffLoginBody = z.object({
  phone: phoneSchema,
  password: passwordSchema,
  deviceLabel: z.string().trim().max(120).optional(),
});

export const refreshBody = z.object({
  refreshToken: z.string().min(10),
});

export const deviceTokenBody = z.object({
  token: z.string().min(10).max(512),
  platform: z
    .enum([DEVICE_PLATFORMS.ANDROID, DEVICE_PLATFORMS.IOS, DEVICE_PLATFORMS.WEB])
    .default(DEVICE_PLATFORMS.ANDROID),
});

export const logoutAllBody = z.object({
  password: z.string().min(1).max(100),
});
