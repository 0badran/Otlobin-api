import { asc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  deliveryAreas,
  deliveryZones,
  platformSettings,
  storeCategories,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  areaBody,
  categoryBody,
  settingsPatchBody,
  zoneBody,
} from "./admin.schema.ts";

export const adminConfigRouter = Router();

adminConfigRouter.get("/settings", async (_req, res) => {
  res.json({ settings: await getPlatformSettingsRow() });
});

adminConfigRouter.patch(
  "/settings",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: settingsPatchBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof settingsPatchBody>;
    const [updated] = await db
      .update(platformSettings)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(platformSettings.id, 1))
      .returning();
    res.json({ settings: updated });
  },
);

adminConfigRouter.get("/categories", async (_req, res) => {
  const categories = await db
    .select()
    .from(storeCategories)
    .orderBy(asc(storeCategories.sortOrder), asc(storeCategories.id));
  res.json({ categories });
});

adminConfigRouter.post(
  "/categories",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: categoryBody }),
  async (req, res) => {
    const [created] = await db
      .insert(storeCategories)
      .values(req.body as z.infer<typeof categoryBody>)
      .returning();
    res.status(201).json({ category: created });
  },
);

adminConfigRouter.patch(
  "/categories/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: categoryBody.partial() }),
  async (req, res) => {
    const [updated] = await db
      .update(storeCategories)
      .set(req.body as Partial<z.infer<typeof categoryBody>>)
      .where(eq(storeCategories.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Category not found");
    res.json({ category: updated });
  },
);

adminConfigRouter.get("/delivery-zones", async (_req, res) => {
  const zones = await db.select().from(deliveryZones).orderBy(asc(deliveryZones.id));
  const areas = await db.select().from(deliveryAreas).orderBy(asc(deliveryAreas.id));
  res.json({ zones, areas });
});

adminConfigRouter.post(
  "/delivery-zones",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: zoneBody }),
  async (req, res) => {
    const [zone] = await db
      .insert(deliveryZones)
      .values(req.body as z.infer<typeof zoneBody>)
      .returning();
    res.status(201).json({ zone });
  },
);

adminConfigRouter.patch(
  "/delivery-zones/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: zoneBody.partial() }),
  async (req, res) => {
    const [zone] = await db
      .update(deliveryZones)
      .set({ ...(req.body as Partial<z.infer<typeof zoneBody>>), updatedAt: new Date() })
      .where(eq(deliveryZones.id, Number(req.params.id)))
      .returning();
    if (!zone) throw notFound("Delivery zone not found");
    res.json({ zone });
  },
);

adminConfigRouter.post(
  "/delivery-areas",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: areaBody }),
  async (req, res) => {
    const [area] = await db
      .insert(deliveryAreas)
      .values(req.body as z.infer<typeof areaBody>)
      .returning();
    res.status(201).json({ area });
  },
);

adminConfigRouter.patch(
  "/delivery-areas/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: areaBody.partial() }),
  async (req, res) => {
    const [area] = await db
      .update(deliveryAreas)
      .set(req.body as Partial<z.infer<typeof areaBody>>)
      .where(eq(deliveryAreas.id, Number(req.params.id)))
      .returning();
    if (!area) throw notFound("Delivery area not found");
    res.json({ area });
  },
);
