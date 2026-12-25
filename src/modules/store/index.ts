import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { storeCatalogRouter } from "./store-catalog.routes.ts";
import { storeProfileRouter, storePublicRouter } from "./store-profile.routes.ts";
import { storeStopsRouter } from "./store-stops.routes.ts";

export const storeRouter = Router();

storeRouter.use(storePublicRouter);
storeRouter.use(requireAuth, requireRoles(USER_ROLES.STORE_USER));
storeRouter.use(storeProfileRouter);
storeRouter.use(storeCatalogRouter);
storeRouter.use(storeStopsRouter);
