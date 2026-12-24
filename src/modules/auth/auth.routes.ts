import { and, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { deviceTokens } from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { authAttemptLimiter, otpSendLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  appleLoginBody,
  customerLoginBody,
  customerRegisterBody,
  deviceTokenBody,
  googleLoginBody,
  logoutAllBody,
  refreshBody,
  sendOtpBody,
  staffLoginBody,
  verifyOtpBody,
} from "./auth.schema.ts";
import {
  loginCustomerWithApple,
  loginCustomerWithGoogle,
  loginCustomerWithPassword,
  loginStaffUser,
  logoutCurrentSession,
  logoutOtherSessionsWithPassword,
  registerCustomer,
  rotateRefreshToken,
  sendCustomerOtp,
  verifyCustomerOtp,
} from "./auth.service.ts";

export const authRouter = Router();

authRouter.post(
  "/customer/send-otp",
  otpSendLimiter,
  validate({ body: sendOtpBody }),
  async (req, res) => {
    const { email } = req.body as z.infer<typeof sendOtpBody>;
    await sendCustomerOtp(email);
    res.status(200).json({ message: "تم إرسال رمز التحقق بنجاح", expiresInSeconds: 300 });
  },
);

authRouter.post(
  "/customer/verify-otp",
  authAttemptLimiter,
  validate({ body: verifyOtpBody }),
  async (req, res) => {
    const result = await verifyCustomerOtp(req.body as z.infer<typeof verifyOtpBody>);
    res.status(200).json(result);
  },
);

authRouter.post(
  "/customer/register",
  authAttemptLimiter,
  validate({ body: customerRegisterBody }),
  async (req, res) => {
    const result = await registerCustomer(req.body as z.infer<typeof customerRegisterBody>);
    res.status(201).json(result);
  },
);

authRouter.post(
  "/customer/login",
  authAttemptLimiter,
  validate({ body: customerLoginBody }),
  async (req, res) => {
    const result = await loginCustomerWithPassword(req.body as z.infer<typeof customerLoginBody>);
    res.status(200).json(result);
  },
);

authRouter.post(
  "/customer/google",
  authAttemptLimiter,
  validate({ body: googleLoginBody }),
  async (req, res) => {
    const result = await loginCustomerWithGoogle(req.body as z.infer<typeof googleLoginBody>);
    res.status(200).json(result);
  },
);

authRouter.post(
  "/customer/apple",
  authAttemptLimiter,
  validate({ body: appleLoginBody }),
  async (req, res) => {
    const result = await loginCustomerWithApple(req.body as z.infer<typeof appleLoginBody>);
    res.status(200).json(result);
  },
);

authRouter.post(
  "/staff/login",
  authAttemptLimiter,
  validate({ body: staffLoginBody }),
  async (req, res) => {
    const result = await loginStaffUser(req.body as z.infer<typeof staffLoginBody>);
    res.status(200).json(result);
  },
);

authRouter.post("/refresh", validate({ body: refreshBody }), async (req, res) => {
  const { refreshToken } = req.body as z.infer<typeof refreshBody>;
  const tokens = await rotateRefreshToken(refreshToken);
  res.status(200).json(tokens);
});

authRouter.post("/logout", requireAuth, async (req, res) => {
  await logoutCurrentSession(req.user!.id, req.user!.sid);
  res.status(200).json({ message: "تم تسجيل الخروج من الجلسة الحالية" });
});

authRouter.post(
  "/logout-all",
  requireAuth,
  requireRoles(USER_ROLES.STORE_USER, USER_ROLES.SHIPPING_COMPANY),
  authAttemptLimiter,
  validate({ body: logoutAllBody }),
  async (req, res) => {
    const { password } = req.body as z.infer<typeof logoutAllBody>;
    await logoutOtherSessionsWithPassword(req.user!.id, req.user!.sid, password);
    res.status(200).json({ message: "تم تسجيل الخروج من جميع الأجهزة الأخرى" });
  },
);

authRouter.post(
  "/device-tokens",
  requireAuth,
  validate({ body: deviceTokenBody }),
  async (req, res) => {
    const { token, platform } = req.body as z.infer<typeof deviceTokenBody>;
    await db
      .insert(deviceTokens)
      .values({
        userId: req.user!.id,
        sessionId: req.user!.sid,
        token,
        platform,
        isActive: true,
        lastSeenAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [deviceTokens.userId, deviceTokens.token],
        set: {
          sessionId: req.user!.sid,
          isActive: true,
          platform,
          lastSeenAt: new Date(),
        },
      });
    res.status(200).json({ message: "تم تسجيل رمز الجهاز بنجاح" });
  },
);

authRouter.delete("/device-tokens", requireAuth, async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  if (token) {
    await db
      .update(deviceTokens)
      .set({ isActive: false })
      .where(and(eq(deviceTokens.userId, req.user!.id), eq(deviceTokens.token, token)));
  }
  res.status(200).json({ message: "تم إلغاء تفعيل رمز الجهاز" });
});
