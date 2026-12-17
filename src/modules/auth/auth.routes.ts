import { and, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import { deviceTokens } from "../../db/schema/index.ts";
import { requireAuth } from "../../middlewares/auth.middleware.ts";
import { authAttemptLimiter, otpSendLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  deviceTokenBody,
  refreshBody,
  sendOtpBody,
  staffLoginBody,
  verifyOtpBody,
} from "./auth.schema.ts";
import {
  loginStaffUser,
  logoutAllSessions,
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
    const { phone } = req.body as z.infer<typeof sendOtpBody>;
    await sendCustomerOtp(phone);
    res.status(200).json({ message: "OTP sent successfully", expiresInSeconds: 300 });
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
  await logoutAllSessions(req.user!.id, req.user!.tokenVersion);
  res.status(200).json({ message: "Logged out from all sessions" });
});

authRouter.post(
  "/device-tokens",
  requireAuth,
  validate({ body: deviceTokenBody }),
  async (req, res) => {
    const { token, platform } = req.body as z.infer<typeof deviceTokenBody>;
    await db
      .insert(deviceTokens)
      .values({ userId: req.user!.id, token, platform, isActive: true, lastSeenAt: new Date() })
      .onConflictDoUpdate({
        target: [deviceTokens.userId, deviceTokens.token],
        set: { isActive: true, platform, lastSeenAt: new Date() },
      });
    res.status(200).json({ message: "Device token registered" });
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
  res.status(200).json({ message: "Device token deactivated" });
});
