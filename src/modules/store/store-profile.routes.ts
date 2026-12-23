import { asc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { type ManualStoreOverride } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { stores, storeSubCategories, storeWorkingHours } from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { isStoreCurrentlyOpen } from "../../services/store-hours.service.ts";
import { notFound } from "../../utils/errors.ts";
import {
  getStoreId,
  statusBody,
  subCategoryBody,
  workingHoursBody,
} from "./store.schema.ts";

export const storeProfileRouter = Router();

function stripStoreCommission<T extends { commissionBpsOverride: number | null }>(store: T) {
  const { commissionBpsOverride: _commission, ...safeStore } = store;
  return safeStore;
}

storeProfileRouter.get("/me", async (req, res) => {
  const storeId = getStoreId(req);
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId));
  if (!store) throw notFound("Store not found");

  const hours = await db
    .select()
    .from(storeWorkingHours)
    .where(eq(storeWorkingHours.storeId, storeId))
    .orderBy(asc(storeWorkingHours.dayOfWeek));

  res.json({
    store: {
      ...stripStoreCommission(store),
      isCurrentlyOpen: isStoreCurrentlyOpen(store.manualOverride as ManualStoreOverride, hours),
    },
    workingHours: hours,
  });
});

storeProfileRouter.patch("/status", validate({ body: statusBody }), async (req, res) => {
  const storeId = getStoreId(req);
  const { manualOverride } = req.body as z.infer<typeof statusBody>;
  const [updated] = await db
    .update(stores)
    .set({ manualOverride, updatedAt: new Date() })
    .where(eq(stores.id, storeId))
    .returning();
  res.json({ store: stripStoreCommission(updated) });
});

storeProfileRouter.put("/working-hours", validate({ body: workingHoursBody }), async (req, res) => {
  const storeId = getStoreId(req);
  const { hours } = req.body as z.infer<typeof workingHoursBody>;

  await db.transaction(async (tx) => {
    for (const slot of hours) {
      await tx
        .insert(storeWorkingHours)
        .values({ storeId, ...slot })
        .onConflictDoUpdate({
          target: [storeWorkingHours.storeId, storeWorkingHours.dayOfWeek],
          set: { openTime: slot.openTime, closeTime: slot.closeTime, isClosedDay: slot.isClosedDay },
        });
    }
  });

  const updatedHours = await db
    .select()
    .from(storeWorkingHours)
    .where(eq(storeWorkingHours.storeId, storeId))
    .orderBy(asc(storeWorkingHours.dayOfWeek));

  res.json({ workingHours: updatedHours });
});

storeProfileRouter.get("/sub-categories", async (req, res) => {
  const storeId = getStoreId(req);
  const rows = await db
    .select()
    .from(storeSubCategories)
    .where(eq(storeSubCategories.storeId, storeId))
    .orderBy(asc(storeSubCategories.sortOrder));
  res.json({ subCategories: rows });
});

storeProfileRouter.post("/sub-categories", validate({ body: subCategoryBody }), async (req, res) => {
  const storeId = getStoreId(req);
  const { nameAr, sortOrder } = req.body as z.infer<typeof subCategoryBody>;
  const [created] = await db
    .insert(storeSubCategories)
    .values({ storeId, nameAr, sortOrder })
    .returning();
  res.status(201).json({ subCategory: created });
});
