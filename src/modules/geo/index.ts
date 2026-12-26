import { Router } from "express";
import { geoRoutes } from "./geo.routes.ts";

export const geoRouter = Router();

geoRouter.use(geoRoutes);
