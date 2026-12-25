import bcrypt from "bcryptjs";
import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  GOODS_TAKEN_STOP_STATUSES,
  PARENT_ORDER_STATUSES,
  STORE_JOIN_REQUEST_STATUSES,
  STORE_STAFF_ROLES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  driverProfiles,
  orderIssues,
  orderStops,
  parentOrders,
  products,
  shippingCompanyProfiles,
  storeCategories,
  storeJoinRequests,
  stores,
  storeUsers,
  users,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { imageUpload } from "../../middlewares/upload.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { sendStoreJoinDecisionEmail } from "../../services/email.service.ts";
import { deleteUploadedFile, saveCompressedImage } from "../../services/image.service.ts";
import { emitAndPushToUser, notifyDriverAssigned } from "../../services/notification.service.ts";
import { listStoreReliability } from "../../services/store-reliability.service.ts";
import { orderAreaLabel } from "../../utils/order-area.ts";
import {
  listReturnedStops,
  revokePendingStopPickupOtps,
} from "../../services/order-lifecycle.service.ts";
import { resetAccountPasswordToDefault, revokeActiveRefreshTokens } from "../auth/auth.service.ts";
import { createShippingCompanyBody } from "../shipping-company/shipping-company.schema.ts";
import {
  acceptCommissionClaim,
  getClaimDetail,
  getCommissionOverview,
  listClaims,
  rejectCommissionClaim,
} from "../../services/commission-claims.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  adminOrdersQuerySchema,
  approveStoreJoinRequestBody,
  banCustomerBody,
  codBlockBody,
  createStoreBody,
  productCommissionBody,
  reassignDriverBody,
  adminClaimListQuery,
  rejectClaimBody,
  rejectStoreJoinRequestBody,
  returnsQuerySchema,
  settlementRangeQuery,
  storeJoinRequestListQuery,
  storeReliabilityQuery,
  updateIssueBody,
  updateStoreAdminBody,
} from "./admin.schema.ts";

export const adminOperationsRouter = Router();

adminOperationsRouter.post(
  "/stores",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: createStoreBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof createStoreBody>;
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phone, body.ownerPhone));
    if (existing) {
      throw conflict("Phone number is already registered", "PHONE_TAKEN");
    }

    const initialPassword = body.ownerPassword ?? body.ownerPhone;
    const passwordHash = await bcrypt.hash(initialPassword, 10);
    const hasDefaultPassword =
      body.ownerPassword === undefined || body.ownerPassword === body.ownerPhone;
    const resolvedOwnerName = (body.ownerName ?? body.name).slice(0, 120);

    const created = await db.transaction(async (tx) => {
      const [store] = await tx
        .insert(stores)
        .values({
          categoryId: body.categoryId,
          name: body.name,
          phone: body.phone,
          email: body.email ?? null,
          addressText: body.addressText ?? null,
          lat: body.lat,
          lng: body.lng,
          isApproved: body.isApproved,
          commissionBpsOverride: body.commissionBpsOverride ?? null,
        })
        .returning();

      const [ownerUser] = await tx
        .insert(users)
        .values({
          phone: body.ownerPhone,
          name: resolvedOwnerName,
          passwordHash,
          role: USER_ROLES.STORE_USER,
          hasDefaultPassword,
        })
        .returning();

      await tx.insert(storeUsers).values({
        userId: ownerUser.id,
        storeId: store.id,
        staffRole: STORE_STAFF_ROLES.OWNER,
      });

      return {
        store,
        ownerUser: {
          id: ownerUser.id,
          phone: ownerUser.phone,
          name: ownerUser.name,
          hasDefaultPassword: ownerUser.hasDefaultPassword,
        },
      };
    });

    res.status(201).json(created);
  },
);

adminOperationsRouter.get(
  "/store-join-requests",
  requireRoles(USER_ROLES.ADMIN),
  validate({ query: storeJoinRequestListQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof storeJoinRequestListQuery>;
    const baseQuery = db
      .select({
        id: storeJoinRequests.id,
        categoryId: storeJoinRequests.categoryId,
        categoryNameAr: storeCategories.nameAr,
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
        status: storeJoinRequests.status,
        rejectionReason: storeJoinRequests.rejectionReason,
        reviewedByAdminId: storeJoinRequests.reviewedByAdminId,
        reviewedAt: storeJoinRequests.reviewedAt,
        createdStoreId: storeJoinRequests.createdStoreId,
        createdAt: storeJoinRequests.createdAt,
        updatedAt: storeJoinRequests.updatedAt,
      })
      .from(storeJoinRequests)
      .leftJoin(storeCategories, eq(storeCategories.id, storeJoinRequests.categoryId));

    const requests = query.status
      ? await baseQuery
          .where(eq(storeJoinRequests.status, query.status))
          .orderBy(desc(storeJoinRequests.createdAt))
      : await baseQuery.orderBy(desc(storeJoinRequests.createdAt));

    res.json({ requests });
  },
);

adminOperationsRouter.post(
  "/store-join-requests/:id/approve",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: approveStoreJoinRequestBody }),
  async (req, res) => {
    const requestId = Number(req.params.id);
    const body = (req.body ?? {}) as z.infer<typeof approveStoreJoinRequestBody>;
    const now = new Date();

    const result = await db.transaction(async (tx) => {
      const [joinRequest] = await tx
        .select()
        .from(storeJoinRequests)
        .where(eq(storeJoinRequests.id, requestId))
        .for("update");
      if (!joinRequest) {
        throw notFound("Store join request not found");
      }
      if (joinRequest.status !== STORE_JOIN_REQUEST_STATUSES.PENDING) {
        throw conflict("هذا الطلب تمت مراجعته بالفعل", "JOIN_REQUEST_ALREADY_REVIEWED");
      }

      const [existingUser] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phone, joinRequest.ownerPhone));
      if (existingUser) {
        throw conflict("رقم هاتف المالك مسجل بالفعل", "PHONE_TAKEN");
      }

      const passwordHash =
        joinRequest.ownerPasswordHash ?? (await bcrypt.hash(joinRequest.ownerPhone, 10));
      const resolvedOwnerName = (joinRequest.ownerName ?? joinRequest.name).slice(0, 120);

      const [store] = await tx
        .insert(stores)
        .values({
          categoryId: joinRequest.categoryId,
          name: joinRequest.name,
          phone: joinRequest.phone,
          email: joinRequest.email,
          addressText: joinRequest.addressText,
          lat: joinRequest.lat,
          lng: joinRequest.lng,
          isApproved: true,
          commissionBpsOverride: body.commissionBpsOverride ?? null,
        })
        .returning();

      const [ownerUser] = await tx
        .insert(users)
        .values({
          phone: joinRequest.ownerPhone,
          name: resolvedOwnerName,
          passwordHash,
          role: USER_ROLES.STORE_USER,
          hasDefaultPassword: joinRequest.hasDefaultPassword,
        })
        .returning();

      await tx.insert(storeUsers).values({
        userId: ownerUser.id,
        storeId: store.id,
        staffRole: STORE_STAFF_ROLES.OWNER,
      });

      const [updatedRequest] = await tx
        .update(storeJoinRequests)
        .set({
          status: STORE_JOIN_REQUEST_STATUSES.APPROVED,
          reviewedByAdminId: req.user!.id,
          reviewedAt: now,
          createdStoreId: store.id,
          updatedAt: now,
        })
        .where(eq(storeJoinRequests.id, requestId))
        .returning({
          id: storeJoinRequests.id,
          status: storeJoinRequests.status,
          categoryId: storeJoinRequests.categoryId,
          name: storeJoinRequests.name,
          phone: storeJoinRequests.phone,
          email: storeJoinRequests.email,
          addressText: storeJoinRequests.addressText,
          ownerName: storeJoinRequests.ownerName,
          ownerPhone: storeJoinRequests.ownerPhone,
          hasDefaultPassword: storeJoinRequests.hasDefaultPassword,
          reviewedByAdminId: storeJoinRequests.reviewedByAdminId,
          reviewedAt: storeJoinRequests.reviewedAt,
          createdStoreId: storeJoinRequests.createdStoreId,
          updatedAt: storeJoinRequests.updatedAt,
        });

      return {
        request: updatedRequest,
        store,
        ownerUser: {
          id: ownerUser.id,
          phone: ownerUser.phone,
          name: ownerUser.name,
          hasDefaultPassword: ownerUser.hasDefaultPassword,
        },
      };
    });

    const emailSent = result.request.email
      ? await sendStoreJoinDecisionEmail({
          decision: "approved",
          email: result.request.email,
          storeName: result.store.name,
          ownerPhone: result.ownerUser.phone ?? result.request.ownerPhone,
          hasDefaultPassword: result.ownerUser.hasDefaultPassword,
        })
      : false;

    res.json({ ...result, emailSent });
  },
);

adminOperationsRouter.post(
  "/store-join-requests/:id/reject",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: rejectStoreJoinRequestBody }),
  async (req, res) => {
    const requestId = Number(req.params.id);
    const { reason } = req.body as z.infer<typeof rejectStoreJoinRequestBody>;
    const now = new Date();

    const updated = await db.transaction(async (tx) => {
      const [joinRequest] = await tx
        .select({
          id: storeJoinRequests.id,
          status: storeJoinRequests.status,
        })
        .from(storeJoinRequests)
        .where(eq(storeJoinRequests.id, requestId))
        .for("update");
      if (!joinRequest) {
        throw notFound("Store join request not found");
      }
      if (joinRequest.status !== STORE_JOIN_REQUEST_STATUSES.PENDING) {
        throw conflict("هذا الطلب تمت مراجعته بالفعل", "JOIN_REQUEST_ALREADY_REVIEWED");
      }

      const [row] = await tx
        .update(storeJoinRequests)
        .set({
          status: STORE_JOIN_REQUEST_STATUSES.REJECTED,
          rejectionReason: reason,
          reviewedByAdminId: req.user!.id,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(storeJoinRequests.id, requestId))
        .returning({
          id: storeJoinRequests.id,
          status: storeJoinRequests.status,
          name: storeJoinRequests.name,
          email: storeJoinRequests.email,
          ownerPhone: storeJoinRequests.ownerPhone,
          rejectionReason: storeJoinRequests.rejectionReason,
          reviewedByAdminId: storeJoinRequests.reviewedByAdminId,
          reviewedAt: storeJoinRequests.reviewedAt,
          updatedAt: storeJoinRequests.updatedAt,
        });

      return row;
    });

    const emailSent = updated.email
      ? await sendStoreJoinDecisionEmail({
          decision: "rejected",
          email: updated.email,
          storeName: updated.name,
          reason,
        })
      : false;

    res.json({ request: updated, emailSent });
  },
);

adminOperationsRouter.post(
  "/stores/:id/reset-password",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const storeId = Number(req.params.id);
    const [ownerLink] = await db
      .select({ userId: storeUsers.userId })
      .from(storeUsers)
      .where(eq(storeUsers.storeId, storeId));
    if (!ownerLink) {
      throw notFound("Store owner not found");
    }

    const result = await resetAccountPasswordToDefault(ownerLink.userId, USER_ROLES.STORE_USER);
    res.json({
      message: "Password reset to default (phone number).",
      ...result,
    });
  },
);

adminOperationsRouter.post(
  "/shipping-companies/:id/reset-password",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const result = await resetAccountPasswordToDefault(
      Number(req.params.id),
      USER_ROLES.SHIPPING_COMPANY,
    );
    res.json({
      message: "Password reset to default (phone number).",
      ...result,
    });
  },
);

adminOperationsRouter.post(
  "/drivers/:id/reset-password",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const result = await resetAccountPasswordToDefault(Number(req.params.id), USER_ROLES.DRIVER);
    res.json({
      message: "Password reset to default (phone number).",
      ...result,
    });
  },
);

adminOperationsRouter.patch(
  "/stores/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: updateStoreAdminBody }),
  async (req, res) => {
    const [updated] = await db
      .update(stores)
      .set({ ...(req.body as z.infer<typeof updateStoreAdminBody>), updatedAt: new Date() })
      .where(eq(stores.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Store not found");
    res.json({ store: updated });
  },
);

adminOperationsRouter.post(
  "/stores/:id/cover",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  imageUpload.single("cover"),
  async (req, res) => {
    if (!req.file) {
      throw badRequest("No cover image uploaded", "MISSING_FILE");
    }

    const storeId = Number(req.params.id);
    const [existing] = await db
      .select({ id: stores.id, coverUrl: stores.coverUrl })
      .from(stores)
      .where(eq(stores.id, storeId));
    if (!existing) throw notFound("Store not found");

    const coverUrl = await saveCompressedImage(req.file.buffer, "stores");
    let updated;
    try {
      [updated] = await db
        .update(stores)
        .set({ coverUrl, updatedAt: new Date() })
        .where(eq(stores.id, storeId))
        .returning();
    } catch (err) {
      await deleteUploadedFile(coverUrl);
      throw err;
    }

    if (existing.coverUrl && existing.coverUrl !== coverUrl) {
      await deleteUploadedFile(existing.coverUrl);
    }

    res.json({ store: updated });
  },
);

adminOperationsRouter.delete(
  "/stores/:id/cover",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const storeId = Number(req.params.id);
    const [existing] = await db
      .select({ id: stores.id, coverUrl: stores.coverUrl })
      .from(stores)
      .where(eq(stores.id, storeId));
    if (!existing) throw notFound("Store not found");

    const [updated] = await db
      .update(stores)
      .set({ coverUrl: null, updatedAt: new Date() })
      .where(eq(stores.id, storeId))
      .returning();

    if (existing.coverUrl) {
      await deleteUploadedFile(existing.coverUrl);
    }

    res.json({ store: updated });
  },
);

adminOperationsRouter.patch(
  "/products/:id/commission",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: productCommissionBody }),
  async (req, res) => {
    const { commissionBpsOverride } = req.body as z.infer<typeof productCommissionBody>;
    const [updated] = await db
      .update(products)
      .set({ commissionBpsOverride, updatedAt: new Date() })
      .where(eq(products.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Product not found");
    res.json({ product: updated });
  },
);

adminOperationsRouter.post(
  "/shipping-companies",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: createShippingCompanyBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof createShippingCompanyBody>;
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phone, body.phone));
    if (existing) {
      throw conflict("Phone number is already registered", "PHONE_TAKEN");
    }
    // Omitted password means the phone number, same as a driver account. The flag records that at
    // write time so nothing has to compare passwords later.
    const initialPassword = body.password ?? body.phone;
    const passwordHash = await bcrypt.hash(initialPassword, 10);
    const hasDefaultPassword = body.password === undefined || body.password === body.phone;
    const hasAddress =
      body.governorate !== undefined ||
      body.city !== undefined ||
      body.addressText !== undefined ||
      body.lat !== undefined;

    const company = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          phone: body.phone,
          name: body.name,
          companyName: body.companyName,
          passwordHash,
          role: USER_ROLES.SHIPPING_COMPANY,
          hasDefaultPassword,
        })
        .returning();

      if (hasAddress) {
        await tx.insert(shippingCompanyProfiles).values({
          userId: created.id,
          governorate: body.governorate ?? null,
          city: body.city ?? null,
          addressText: body.addressText ?? null,
          lat: body.lat ?? null,
          lng: body.lng ?? null,
        });
      }

      return created;
    });

    res.status(201).json({
      company: {
        id: company.id,
        name: company.name,
        companyName: company.companyName,
        phone: company.phone,
        hasDefaultPassword: company.hasDefaultPassword,
        governorate: body.governorate ?? null,
        city: body.city ?? null,
        addressText: body.addressText ?? null,
        lat: body.lat ?? null,
        lng: body.lng ?? null,
      },
    });
  },
);

adminOperationsRouter.get("/shipping-companies", async (_req, res) => {
  const companies = await db
    .select({
      id: users.id,
      name: users.name,
      companyName: users.companyName,
      phone: users.phone,
      isActive: users.isActive,
      hasDefaultPassword: users.hasDefaultPassword,
      governorate: shippingCompanyProfiles.governorate,
      city: shippingCompanyProfiles.city,
      addressText: shippingCompanyProfiles.addressText,
      lat: shippingCompanyProfiles.lat,
      lng: shippingCompanyProfiles.lng,
      createdAt: users.createdAt,
    })
    .from(users)
    .leftJoin(shippingCompanyProfiles, eq(shippingCompanyProfiles.userId, users.id))
    .where(eq(users.role, USER_ROLES.SHIPPING_COMPANY))
    .orderBy(desc(users.createdAt));

  const driverCounts = await db
    .select({ companyId: users.shippingCompanyId, count: sql<number>`count(*)::int` })
    .from(users)
    .where(eq(users.role, USER_ROLES.DRIVER))
    .groupBy(users.shippingCompanyId);

  const countMap = new Map(driverCounts.map((c) => [c.companyId, c.count]));
  res.json({
    companies: companies.map((c) => ({ ...c, driversCount: countMap.get(c.id) ?? 0 })),
  });
});

/**
 * Every order, every status, one row each, for the admin screen. Cancelled orders included: they
 * leave the company board but they never leave this list.
 */
adminOperationsRouter.get(
  "/orders",
  requireRoles(USER_ROLES.ADMIN),
  validate({ query: adminOrdersQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof adminOrdersQuerySchema>;

    const driverUser = alias(users, "driver_user");
    const companyUser = alias(users, "company_user");

    const conditions = [];
    if (query.status) {
      conditions.push(eq(parentOrders.status, query.status));
    }
    if (query.driverId !== undefined) {
      conditions.push(eq(parentOrders.driverId, query.driverId));
    }
    if (query.from) {
      conditions.push(gte(parentOrders.createdAt, query.from));
    }
    if (query.to) {
      conditions.push(lt(parentOrders.createdAt, query.to));
    }
    if (query.companyId !== undefined) {
      const companyDriverIds = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, USER_ROLES.DRIVER), eq(users.shippingCompanyId, query.companyId)));
      if (companyDriverIds.length === 0) {
        res.json({ orders: [], total: 0, limit: query.limit, offset: query.offset });
        return;
      }
      conditions.push(
        inArray(
          parentOrders.driverId,
          companyDriverIds.map((d) => d.id),
        ),
      );
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(parentOrders)
      .where(where);

    const rows = await db
      .select({
        id: parentOrders.id,
        orderNumber: parentOrders.orderNumber,
        status: parentOrders.status,
        createdAt: parentOrders.createdAt,
        addressSnapshot: parentOrders.addressSnapshot,
        storesCount: parentOrders.stopsCount,
        customerTotalPiasters: parentOrders.totalCustomerDuePiasters,
        commissionPiasters: parentOrders.totalPlatformCommissionPiasters,
        deliveredAt: parentOrders.deliveredAt,
        cancelledAt: parentOrders.cancelledAt,
        driverId: parentOrders.driverId,
        driverName: driverUser.name,
        companyId: driverUser.shippingCompanyId,
        companyName: companyUser.companyName,
      })
      .from(parentOrders)
      .leftJoin(driverUser, eq(parentOrders.driverId, driverUser.id))
      .leftJoin(companyUser, eq(companyUser.id, driverUser.shippingCompanyId))
      .where(where)
      .orderBy(desc(parentOrders.createdAt))
      .limit(query.limit)
      .offset(query.offset);

    res.json({
      orders: rows.map(({ addressSnapshot, ...row }) => ({
        ...row,
        areaNameAr: orderAreaLabel(addressSnapshot),
      })),
      total: totalRow?.total ?? 0,
      limit: query.limit,
      offset: query.offset,
    });
  },
);

adminOperationsRouter.post(
  "/orders/:id/reassign-driver",
  validate({ params: adminIdParam, body: reassignDriverBody }),
  async (req, res) => {
    const orderId = Number(req.params.id);
    const { newDriverId } = req.body as z.infer<typeof reassignDriverBody>;

    const [driver] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, newDriverId), eq(users.role, USER_ROLES.DRIVER), eq(users.isActive, true)));
    if (!driver) throw badRequest("Target driver not found or inactive", "DRIVER_NOT_FOUND");

    const updated = await db.transaction(async (tx) => {
      const [order] = await tx.select().from(parentOrders).where(eq(parentOrders.id, orderId)).for("update");
      if (!order) throw notFound("Order not found");
      // The admin repairs a broken assignment, he does not dispatch: a ready order with no driver
      // is the company's to take, not his to give away.
      const stops = await tx
        .select({ id: orderStops.id, status: orderStops.status })
        .from(orderStops)
        .where(eq(orderStops.parentOrderId, orderId));

      // Checked before the stage, so an order already carrying goods always says why rather than
      // falling back to a generic stage error. Same rule as the company side.
      if (
        stops.some((stop) => (GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(stop.status))
      ) {
        throw conflict(
          "The driver has already taken goods from a store, so this order cannot be reassigned",
          "GOODS_ALREADY_PICKED_UP",
        );
      }

      if (
        ![
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
        ].includes(order.status as typeof PARENT_ORDER_STATUSES.DRIVER_ASSIGNED)
      ) {
        throw badRequest("Driver cannot be reassigned in this order stage", "INVALID_ORDER_STATE");
      }

      const stopIds = stops.map((s) => s.id);
      await revokePendingStopPickupOtps(tx, stopIds, { onlyUnverified: true });

      const now = new Date();
      const [next] = await tx
        .update(parentOrders)
        // The repaired assignment starts the no-pickup clock again for the new driver.
        .set({
          driverId: newDriverId,
          driverAssignedAt: now,
          driverNoPickupNotifiedAt: null,
          updatedAt: now,
        })
        .where(eq(parentOrders.id, orderId))
        .returning();
      return next;
    });

    // Same brief the company assignment sends, so the replacement driver has the stops and amounts.
    await notifyDriverAssigned(orderId, newDriverId);
    res.json({ order: updated });
  },
);

/**
 * How each store has behaved over a window, worst first: what it was sent, what it lost, what it
 * accepted and then came up short on, and the ratio between them. The same numbers the weekly
 * reliability pass uses, so the admin can look without waiting for a notification.
 */
adminOperationsRouter.get(
  "/stores/reliability",
  requireRoles(USER_ROLES.ADMIN),
  validate({ query: storeReliabilityQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof storeReliabilityQuery>;
    res.json(await listStoreReliability({ days: query.days, limit: query.limit }));
  },
);

/**
 * The review queue. Defaults to what is waiting, because that is the only thing the admin acts on.
 */
adminOperationsRouter.get(
  "/commission/claims",
  requireRoles(USER_ROLES.ADMIN),
  validate({ query: adminClaimListQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof adminClaimListQuery>;
    res.json(await listClaims(query));
  },
);

/**
 * One claim with the ledger rows it covers, so the figure can be checked against the orders before
 * it is accepted.
 */
adminOperationsRouter.get(
  "/commission/claims/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    res.json(await getClaimDetail(Number(req.params.id)));
  },
);

/**
 * Accepting means the money actually arrived. The covered rows are recomputed and must still match
 * the claim, otherwise the claim is stale and the company submits a new one.
 */
adminOperationsRouter.patch(
  "/commission/claims/:id/accept",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const claim = await acceptCommissionClaim(Number(req.params.id), req.user!.id);
    res.json({ claim });
  },
);

/**
 * Rejecting means it did not arrive. Nothing settles, the amount stays outstanding for the company,
 * and the reason travels with the rejection so the company knows what to fix.
 */
adminOperationsRouter.patch(
  "/commission/claims/:id/reject",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: rejectClaimBody }),
  async (req, res) => {
    const { reason } = req.body as z.infer<typeof rejectClaimBody>;
    const claim = await rejectCommissionClaim(Number(req.params.id), req.user!.id, reason);
    res.json({ claim });
  },
);

/**
 * What every company owes right now, how old it is, what is waiting for review, and what was
 * accepted inside the range. This replaces the old settlement preview: the admin no longer closes a
 * period, each company settles its own balance and the admin accepts or rejects the claim.
 */
adminOperationsRouter.get(
  "/commission/overview",
  requireRoles(USER_ROLES.ADMIN),
  validate({ query: settlementRangeQuery }),
  async (req, res) => {
    const { from, to } = req.validatedQuery as z.infer<typeof settlementRangeQuery>;
    res.json({ overview: await getCommissionOverview(from, to) });
  },
);

adminOperationsRouter.get("/issues", async (_req, res) => {
  const issues = await db.select().from(orderIssues).orderBy(desc(orderIssues.createdAt)).limit(50);
  res.json({ issues });
});

adminOperationsRouter.get(
  "/returns",
  validate({ query: returnsQuerySchema }),
  async (req, res) => {
    const filters = req.validatedQuery as z.infer<typeof returnsQuerySchema>;
    const returns = await listReturnedStops(db, filters);
    res.json({ returns });
  },
);

adminOperationsRouter.patch(
  "/issues/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: updateIssueBody }),
  async (req, res) => {
    const { status, adminNote, adminReply } = req.body as z.infer<typeof updateIssueBody>;
    const now = new Date();
    const [updated] = await db
      .update(orderIssues)
      .set({
        status,
        adminNote: adminNote ?? null,
        // A reply is stamped when it is written, not when the status changes, so the customer can
        // tell when he was actually answered. Sending no reply leaves the old one where it is.
        ...(adminReply !== undefined
          ? {
              adminReply: adminReply === "" ? null : adminReply,
              repliedAt: adminReply === "" ? null : now,
            }
          : {}),
        resolvedByAdminId: req.user!.id,
        updatedAt: now,
      })
      .where(eq(orderIssues.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Issue not found");
    res.json({ issue: updated });
  },
);

adminOperationsRouter.patch(
  "/customers/:id/ban",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: banCustomerBody }),
  async (req, res) => {
    const customerId = Number(req.params.id);
    const { isBanned, reason, resetFailedCodCount } = req.body as z.infer<typeof banCustomerBody>;

    const [customer] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, customerId), eq(users.role, USER_ROLES.CUSTOMER)));
    if (!customer) throw notFound("Customer not found");

    const now = new Date();
    const [updated] = await db
      .update(users)
      .set({
        isBanned,
        isCodBlocked: isBanned,
        banReason: isBanned ? reason ?? "Banned by administrator" : null,
        bannedAt: isBanned ? now : null,
        failedCodCount: resetFailedCodCount ? 0 : customer.failedCodCount,
        tokenVersion: isBanned ? customer.tokenVersion + 1 : customer.tokenVersion,
        updatedAt: now,
      })
      .where(eq(users.id, customerId))
      .returning();

    if (isBanned) {
      await revokeActiveRefreshTokens(db, customerId, now);
      disconnectUserSockets(customerId);
    }

    res.json({
      customer: {
        id: updated.id,
        phone: updated.phone,
        isBanned: updated.isBanned,
        isCodBlocked: updated.isCodBlocked,
        failedCodCount: updated.failedCodCount,
        unpaidDebtPiasters: updated.unpaidDebtPiasters,
      },
    });
  },
);

adminOperationsRouter.patch(
  "/customers/:id/cod-block",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: codBlockBody }),
  async (req, res) => {
    const { isCodBlocked } = req.body as z.infer<typeof codBlockBody>;
    const [updated] = await db
      .update(users)
      .set({ isCodBlocked, updatedAt: new Date() })
      .where(and(eq(users.id, Number(req.params.id)), eq(users.role, USER_ROLES.CUSTOMER)))
      .returning();
    if (!updated) throw notFound("Customer not found");
    res.json({ customer: { id: updated.id, isCodBlocked: updated.isCodBlocked } });
  },
);
