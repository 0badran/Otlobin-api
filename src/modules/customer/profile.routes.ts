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
  phoneChangeRequestBody,
  phoneChangeVerifyBody,
} from "./customer.schema.ts";
import {
  closeCustomerAccount,
  confirmPhoneChange,
  getCustomerProfile,
  requestPhoneChange,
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
 * A phone change is two calls: the code goes to the new number, and the number only moves when that
 * code comes back. Sending is behind the same limiter as the login OTP.
 */
customerProfileRouter.post(
  "/me/phone/request",
  otpSendLimiter,
  validate({ body: phoneChangeRequestBody }),
  async (req, res) => {
    const { phone } = req.body as z.infer<typeof phoneChangeRequestBody>;
    await requestPhoneChange(req.user!.id, phone);
    res.status(200).json({ message: "Code sent to the new number", expiresInSeconds: 300 });
  },
);

customerProfileRouter.post(
  "/me/phone/verify",
  authAttemptLimiter,
  validate({ body: phoneChangeVerifyBody }),
  async (req, res) => {
    const { phone, code } = req.body as z.infer<typeof phoneChangeVerifyBody>;
    const customer = await confirmPhoneChange(req.user!.id, phone, code);
    res.status(200).json({ customer });
  },
);

customerProfileRouter.delete("/me", async (req, res) => {
  await closeCustomerAccount(req.user!.id);
  res.status(200).json({
    message: "Account closed. Its history stays for the orders and money that reference it.",
  });
});
