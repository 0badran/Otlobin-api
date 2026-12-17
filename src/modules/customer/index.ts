import { Router } from "express";
import { addressesRouter } from "./addresses.routes.ts";
import { catalogRouter } from "./catalog.routes.ts";

export const customerRouter = Router();

customerRouter.use(addressesRouter);
customerRouter.use(catalogRouter);
