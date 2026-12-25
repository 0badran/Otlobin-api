import bcrypt from "bcryptjs";
import { and, asc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  STORE_JOIN_REQUEST_STATUSES,
  type ManualStoreOverride,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  storeCategories,
  storeJoinRequests,
  stores,
  storeSubCategories,
  storeWorkingHours,
  users,
} from "../../db/schema/index.ts";
import { authAttemptLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { notifyAdminsStoreJoinRequest } from "../../services/notification.service.ts";
import { isStoreCurrentlyOpen } from "../../services/store-hours.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import {
  getStoreId,
  statusBody,
  storeIdParam,
  storeJoinRequestBody,
  storePasswordBody,
  subCategoryBody,
  updateSubCategoryBody,
  workingHoursBody,
} from "./store.schema.ts";

export const storePublicRouter = Router();
export const storeProfileRouter = Router();

storePublicRouter.post(
  "/join-requests",
  authAttemptLimiter,
  validate({ body: storeJoinRequestBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof storeJoinRequestBody>;

    const [category] = await db
      .select({ id: storeCategories.id, isActive: storeCategories.isActive })
      .from(storeCategories)
      .where(eq(storeCategories.id, body.categoryId));
    if (!category || !category.isActive) {
      throw badRequest("التصنيف المحدد غير موجود أو غير نشط", "INVALID_CATEGORY");
    }

    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phone, body.ownerPhone));
    if (existingUser) {
      throw conflict("رقم هاتف المالك مسجل بالفعل", "PHONE_TAKEN");
    }

    const [pendingRequest] = await db
      .select({ id: storeJoinRequests.id })
      .from(storeJoinRequests)
      .where(
        and(
          eq(storeJoinRequests.ownerPhone, body.ownerPhone),
          eq(storeJoinRequests.status, STORE_JOIN_REQUEST_STATUSES.PENDING),
        ),
      );
    if (pendingRequest) {
      throw conflict("يوجد طلب انضمام قيد المراجعة بالفعل لهذا الرقم", "JOIN_REQUEST_PENDING");
    }

    const ownerPasswordHash =
      body.ownerPassword !== undefined ? await bcrypt.hash(body.ownerPassword, 10) : null;
    const hasDefaultPassword =
      body.ownerPassword === undefined || body.ownerPassword === body.ownerPhone;

    const [created] = await db
      .insert(storeJoinRequests)
      .values({
        categoryId: body.categoryId,
        name: body.name,
        phone: body.phone,
        email: body.email ?? null,
        addressText: body.addressText ?? null,
        lat: body.lat,
        lng: body.lng,
        ownerName: body.ownerName ?? null,
        ownerPhone: body.ownerPhone,
        ownerPasswordHash,
        hasDefaultPassword,
        notes: body.notes ?? null,
        status: STORE_JOIN_REQUEST_STATUSES.PENDING,
      })
      .returning({
        id: storeJoinRequests.id,
        status: storeJoinRequests.status,
        categoryId: storeJoinRequests.categoryId,
        name: storeJoinRequests.name,
        phone: storeJoinRequests.phone,
        email: storeJoinRequests.email,
        addressText: storeJoinRequests.addressText,
        lat: storeJoinRequests.lat,
        lng: storeJoinRequests.lng,
        ownerName: storeJoinRequests.ownerName,
        ownerPhone: storeJoinRequests.ownerPhone,
        hasDefaultPassword: storeJoinRequests.hasDefaultPassword,
        notes: storeJoinRequests.notes,
        createdAt: storeJoinRequests.createdAt,
      });

    await notifyAdminsStoreJoinRequest({
      requestId: created.id,
      storeName: created.name,
      ownerPhone: created.ownerPhone,
      categoryId: created.categoryId,
    });

    res.status(201).json({ request: created });
  },
);

function stripStoreCommission<T extends { commissionBpsOverride: number | null }>(store: T) {
  const { commissionBpsOverride: _commission, ...safeStore } = store;
  return safeStore;
}

storeProfileRouter.get("/me", async (req, res) => {
  const storeId = getStoreId(req);
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId));
  if (!store) throw notFound("Store not found");

  const [hours, ownerRows] = await Promise.all([
    db
      .select()
      .from(storeWorkingHours)
      .where(eq(storeWorkingHours.storeId, storeId))
      .orderBy(asc(storeWorkingHours.dayOfWeek)),
    db
      .select({ hasDefaultPassword: users.hasDefaultPassword })
      .from(users)
      .where(eq(users.id, req.user!.id)),
  ]);

  res.json({
    store: {
      ...stripStoreCommission(store),
      isCurrentlyOpen: isStoreCurrentlyOpen(store.manualOverride as ManualStoreOverride, hours),
    },
    workingHours: hours,
    hasDefaultPassword: ownerRows[0]?.hasDefaultPassword ?? false,
  });
});

/**
 * The store owner sets their own password. Mirrors PATCH /driver/password and
 * PATCH /shipping-company/me/password. Active sessions are NOT revoked automatically; signing out
 * other devices requires an explicit POST /api/v1/auth/logout-all call with the password.
 */
storeProfileRouter.patch(
  "/me/password",
  authAttemptLimiter,
  validate({ body: storePasswordBody }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body as z.infer<typeof storePasswordBody>;

    const [user] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user?.passwordHash) {
      throw badRequest("This account has no password to change", "NO_PASSWORD");
    }

    const matches = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!matches) {
      throw badRequest("Current password is incorrect", "INVALID_PASSWORD");
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await db
      .update(users)
      .set({ passwordHash, hasDefaultPassword: false, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    res.json({
      message: "Password changed successfully.",
      requiresRelogin: false,
      hasDefaultPassword: false,
    });
  },
);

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

storeProfileRouter.patch(
  "/sub-categories/:id",
  validate({ params: storeIdParam, body: updateSubCategoryBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const subCategoryId = Number(req.params.id);
    const body = req.body as z.infer<typeof updateSubCategoryBody>;

    const [updated] = await db
      .update(storeSubCategories)
      .set(body)
      .where(and(eq(storeSubCategories.id, subCategoryId), eq(storeSubCategories.storeId, storeId)))
      .returning();
    if (!updated) throw notFound("Sub-category not found");

    res.json({ subCategory: updated });
  },
);

storeProfileRouter.delete(
  "/sub-categories/:id",
  validate({ params: storeIdParam }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const subCategoryId = Number(req.params.id);

    const [deleted] = await db
      .delete(storeSubCategories)
      .where(and(eq(storeSubCategories.id, subCategoryId), eq(storeSubCategories.storeId, storeId)))
      .returning({ id: storeSubCategories.id });
    if (!deleted) throw notFound("Sub-category not found");

    res.json({ deleted: true, subCategoryId: deleted.id });
  },
);
