import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { orderFeedbackRouter } from "./order-feedback.routes.ts";
import { orderStopsRouter } from "./order-stops.routes.ts";
import { ordersCoreRouter } from "./orders.routes.ts";

export const ordersRouter = Router();

ordersRouter.use(requireAuth, requireRoles(USER_ROLES.CUSTOMER));
ordersRouter.use(ordersCoreRouter);
ordersRouter.use(orderStopsRouter);
ordersRouter.use(orderFeedbackRouter);
