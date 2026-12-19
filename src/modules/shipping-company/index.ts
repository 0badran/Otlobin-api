import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { shippingCompanyRoutes } from "./shipping-company.routes.ts";

export const shippingCompanyRouter = Router();

shippingCompanyRouter.use(requireAuth, requireRoles(USER_ROLES.SHIPPING_COMPANY));
shippingCompanyRouter.use(shippingCompanyRoutes);
