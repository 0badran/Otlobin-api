import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { adminCatalogRouter } from "./admin-catalog.routes.ts";
import { adminConfigRouter } from "./admin-config.routes.ts";
import { adminOperationsRouter } from "./admin-operations.routes.ts";

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRoles(USER_ROLES.ADMIN, USER_ROLES.SHIPPING_MANAGER));
adminRouter.use(adminConfigRouter);
adminRouter.use(adminCatalogRouter);
adminRouter.use(adminOperationsRouter);
