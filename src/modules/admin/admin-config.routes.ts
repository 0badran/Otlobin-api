import { asc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  banners,
  deliveryAreas,
  deliveryZones,
  platformSettings,
  storeCategories,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { imageUpload } from "../../middlewares/upload.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { deleteUploadedFile, saveCompressedImage } from "../../services/image.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import { numericInput } from "../../utils/validation.ts";
import {
  adminIdParam,
  areaBody,
  bannerPatchBody,
  categoryBody,
  settingsPatchBody,
  zoneBody,
} from "./admin.schema.ts";

const bannerCreateFieldsSchema = z.object({
  sortOrder: numericInput(z.coerce.number().int()).default(0),
  isActive: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? true : v === "true")),
});

export const adminConfigRouter = Router();

adminConfigRouter.get("/settings", async (req, res) => {
  const settings = await getPlatformSettingsRow();
  if (req.user?.role !== USER_ROLES.ADMIN) {
    const { fallbackCommissionBps: _commission, ...publicSettings } = settings;
    res.json({ settings: publicSettings });
    return;
  }
  res.json({ settings });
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

adminConfigRouter.get("/categories", async (req, res) => {
  const categories = await db
    .select()
    .from(storeCategories)
    .orderBy(asc(storeCategories.sortOrder), asc(storeCategories.id));
  if (req.user?.role !== USER_ROLES.ADMIN) {
    res.json({
      categories: categories.map(({ defaultCommissionBps: _commission, ...rest }) => rest),
    });
    return;
  }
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

adminConfigRouter.get("/banners", requireRoles(USER_ROLES.ADMIN), async (_req, res) => {
  const rows = await db
    .select()
    .from(banners)
    .orderBy(asc(banners.sortOrder), asc(banners.id));
  res.json({ banners: rows });
});

adminConfigRouter.post(
  "/banners",
  requireRoles(USER_ROLES.ADMIN),
  imageUpload.single("image"),
  async (req, res) => {
    if (!req.file) {
      throw badRequest("No banner image uploaded", "MISSING_FILE");
    }

    const parsed = bannerCreateFieldsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest("Invalid request body", "VALIDATION_ERROR", parsed.error.flatten());
    }

    const imageUrl = await saveCompressedImage(req.file.buffer, "banners");
    let created;
    try {
      [created] = await db
        .insert(banners)
        .values({
          imageUrl,
          sortOrder: parsed.data.sortOrder,
          isActive: parsed.data.isActive,
        })
        .returning();
    } catch (err) {
      await deleteUploadedFile(imageUrl);
      throw err;
    }

    res.status(201).json({ banner: created });
  },
);

adminConfigRouter.patch(
  "/banners/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: bannerPatchBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof bannerPatchBody>;
    const [updated] = await db
      .update(banners)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(banners.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Banner not found");
    res.json({ banner: updated });
  },
);

adminConfigRouter.post(
  "/banners/:id/image",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  imageUpload.single("image"),
  async (req, res) => {
    if (!req.file) {
      throw badRequest("No banner image uploaded", "MISSING_FILE");
    }

    const bannerId = Number(req.params.id);
    const [existing] = await db
      .select({ id: banners.id, imageUrl: banners.imageUrl })
      .from(banners)
      .where(eq(banners.id, bannerId));
    if (!existing) throw notFound("Banner not found");

    const imageUrl = await saveCompressedImage(req.file.buffer, "banners");
    let updated;
    try {
      [updated] = await db
        .update(banners)
        .set({ imageUrl, updatedAt: new Date() })
        .where(eq(banners.id, bannerId))
        .returning();
    } catch (err) {
      await deleteUploadedFile(imageUrl);
      throw err;
    }

    if (existing.imageUrl && existing.imageUrl !== imageUrl) {
      await deleteUploadedFile(existing.imageUrl);
    }

    res.json({ banner: updated });
  },
);

adminConfigRouter.delete(
  "/banners/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const [deleted] = await db
      .delete(banners)
      .where(eq(banners.id, Number(req.params.id)))
      .returning();
    if (!deleted) throw notFound("Banner not found");

    await deleteUploadedFile(deleted.imageUrl);
    res.json({ message: "Banner deleted" });
  },
);
