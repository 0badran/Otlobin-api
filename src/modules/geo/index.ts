import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { geoRoutes } from "./geo.routes.ts";

export const geoRouter = Router();

geoRouter.use(requireAuth, requireRoles(USER_ROLES.ADMIN, USER_ROLES.SHIPPING_COMPANY));
geoRouter.use(geoRoutes);
