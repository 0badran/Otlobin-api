import { Router } from "express";
import { addressesRouter } from "./addresses.routes.ts";
import { appSettingsRouter } from "./app-settings.routes.ts";
import { catalogRouter } from "./catalog.routes.ts";
import { customerIssuesRouter } from "./issues.routes.ts";
import { customerProfileRouter } from "./profile.routes.ts";

export const customerRouter = Router();

customerRouter.use(addressesRouter);
customerRouter.use(appSettingsRouter);
customerRouter.use(catalogRouter);
customerRouter.use(customerIssuesRouter);
customerRouter.use(customerProfileRouter);
