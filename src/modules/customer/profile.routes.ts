import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import {
  authAttemptLimiter,
  otpSendLimiter,
} from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  customerProfilePatchBody,
  emailChangeRequestBody,
  emailChangeVerifyBody,
} from "./customer.schema.ts";
import {
  closeCustomerAccount,
  confirmEmailChange,
  getCustomerProfile,
  requestEmailChange,
  updateCustomerName,
} from "./profile.service.ts";

export const customerProfileRouter = Router();

customerProfileRouter.use(requireAuth, requireRoles(USER_ROLES.CUSTOMER));

customerProfileRouter.get("/me", async (req, res) => {
  res.json({ customer: await getCustomerProfile(req.user!.id) });
});

customerProfileRouter.patch(
  "/me",
  validate({ body: customerProfilePatchBody }),
  async (req, res) => {
    const { name } = req.body as z.infer<typeof customerProfilePatchBody>;
    res.json({ customer: await updateCustomerName(req.user!.id, name) });
  },
);

/**
 * An email change is two calls: the code goes to the new address, and the email only moves when
 * that code comes back. Sending is behind the same limiter as the login OTP.
 */
customerProfileRouter.post(
  "/me/email/request",
  otpSendLimiter,
  validate({ body: emailChangeRequestBody }),
  async (req, res) => {
    const { email } = req.body as z.infer<typeof emailChangeRequestBody>;
    await requestEmailChange(req.user!.id, email);
    res.status(200).json({ message: "Code sent to the new email address", expiresInSeconds: 300 });
  },
);

customerProfileRouter.post(
  "/me/email/verify",
  authAttemptLimiter,
  validate({ body: emailChangeVerifyBody }),
  async (req, res) => {
    const { email, code } = req.body as z.infer<typeof emailChangeVerifyBody>;
    const customer = await confirmEmailChange(req.user!.id, email, code);
    res.status(200).json({ customer });
  },
);

customerProfileRouter.delete("/me", async (req, res) => {
  await closeCustomerAccount(req.user!.id);
  res.status(200).json({
    message: "Account closed. Its history stays for the orders and money that reference it.",
  });
});
