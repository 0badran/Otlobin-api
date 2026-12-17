import bcrypt from "bcryptjs";
import { and, asc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  STORE_STAFF_ROLES,
  USER_ROLES,
  type ManualStoreOverride,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  stores,
  storeSubCategories,
  storeUsers,
  storeWorkingHours,
  users,
} from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { isStoreCurrentlyOpen } from "../../services/store-hours.service.ts";
import { forbidden, notFound } from "../../utils/errors.ts";
import {
  createStaffBody,
  getStoreId,
  statusBody,
  subCategoryBody,
  workingHoursBody,
} from "./store.schema.ts";

export const storeProfileRouter = Router();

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
      ...store,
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
  res.json({ store: updated });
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

storeProfileRouter.get("/staff", async (req, res) => {
  const storeId = getStoreId(req);
  const staff = await db
    .select({
      userId: users.id,
      name: users.name,
      phone: users.phone,
      staffRole: storeUsers.staffRole,
      isActive: users.isActive,
    })
    .from(storeUsers)
    .innerJoin(users, eq(storeUsers.userId, users.id))
    .where(eq(storeUsers.storeId, storeId));
  res.json({ staff });
});

storeProfileRouter.post("/staff", validate({ body: createStaffBody }), async (req, res) => {
  const storeId = getStoreId(req);
  const [caller] = await db
    .select()
    .from(storeUsers)
    .where(and(eq(storeUsers.storeId, storeId), eq(storeUsers.userId, req.user!.id)));
  if (!caller || caller.staffRole !== STORE_STAFF_ROLES.OWNER) {
    throw forbidden("Only the store owner can add staff accounts", "OWNER_ONLY");
  }

  const body = req.body as z.infer<typeof createStaffBody>;
  const passwordHash = await bcrypt.hash(body.password, 10);

  const created = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        phone: body.phone,
        name: body.name,
        passwordHash,
        role: USER_ROLES.STORE_USER,
      })
      .returning();

    await tx.insert(storeUsers).values({
      userId: user.id,
      storeId,
      staffRole: STORE_STAFF_ROLES.STAFF,
    });

    return { id: user.id, name: user.name, phone: user.phone, staffRole: STORE_STAFF_ROLES.STAFF };
  });

  res.status(201).json({ staffMember: created });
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
