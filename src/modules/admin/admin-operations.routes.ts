import bcrypt from "bcryptjs";
import { and, desc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  LEDGER_ENTRY_TYPES,
  PARENT_ORDER_STATUSES,
  STORE_STAFF_ROLES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  driverProfiles,
  financialLedger,
  orderIssues,
  orderStops,
  parentOrders,
  products,
  stores,
  storeUsers,
  users,
  weeklySettlements,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { emitAndPushToUser } from "../../services/notification.service.ts";
import { revokePendingStopPickupOtps } from "../../services/order-lifecycle.service.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  banCustomerBody,
  closeSettlementBody,
  codBlockBody,
  createDriverBody,
  createStoreBody,
  productCommissionBody,
  reassignDriverBody,
  settlementRangeQuery,
  updateIssueBody,
  updateStoreAdminBody,
} from "./admin.schema.ts";

export const adminOperationsRouter = Router();

async function computeSettlementPreview(from: Date, to: Date) {
  const [orderStats] = await db
    .select({
      ordersCount: sql<number>`count(*) filter (where ${parentOrders.status} = 'delivered')::int`,
      grossSalesPiasters: sql<number>`coalesce(sum(${parentOrders.subtotalPiasters}) filter (where ${parentOrders.status} = 'delivered'), 0)::int`,
    })
    .from(parentOrders)
    .where(and(gte(parentOrders.createdAt, from), lte(parentOrders.createdAt, to)));

  const ledgerSums = await db
    .select({
      entryType: financialLedger.entryType,
      total: sql<number>`coalesce(sum(${financialLedger.amountPiasters}), 0)::int`,
    })
    .from(financialLedger)
    .where(
      and(
        gte(financialLedger.createdAt, from),
        lte(financialLedger.createdAt, to),
        isNull(financialLedger.settlementId),
      ),
    )
    .groupBy(financialLedger.entryType);

  const byType = new Map(ledgerSums.map((r) => [r.entryType, r.total]));
  const commissionAccrued = byType.get(LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED) ?? 0;
  const commissionReversed = byType.get(LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN) ?? 0;
  const netCommissionDue = Math.max(0, commissionAccrued + commissionReversed);

  return {
    periodStart: from,
    periodEnd: to,
    totalOrdersCount: orderStats?.ordersCount ?? 0,
    totalGrossSalesPiasters: orderStats?.grossSalesPiasters ?? 0,
    totalPlatformCommissionPiasters: netCommissionDue,
    totalShippingDeliveryFeePiasters: byType.get(LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED) ?? 0,
    totalCustomerDebtCollectedPiasters: byType.get(LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED) ?? 0,
    netDueToPlatformPiasters: netCommissionDue,
  };
}

adminOperationsRouter.post(
  "/stores",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: createStoreBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof createStoreBody>;
    const passwordHash = await bcrypt.hash(body.ownerPassword, 10);

    const created = await db.transaction(async (tx) => {
      const [store] = await tx
        .insert(stores)
        .values({
          categoryId: body.categoryId,
          name: body.name,
          phone: body.phone,
          addressText: body.addressText,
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
          name: body.ownerName,
          passwordHash,
          role: USER_ROLES.STORE_USER,
        })
        .returning();

      await tx.insert(storeUsers).values({
        userId: ownerUser.id,
        storeId: store.id,
        staffRole: STORE_STAFF_ROLES.OWNER,
      });

      return { store, ownerUser: { id: ownerUser.id, phone: ownerUser.phone, name: ownerUser.name } };
    });

    res.status(201).json(created);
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

adminOperationsRouter.post("/drivers", validate({ body: createDriverBody }), async (req, res) => {
  const body = req.body as z.infer<typeof createDriverBody>;
  const passwordHash = await bcrypt.hash(body.password, 10);

  const created = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ phone: body.phone, name: body.name, passwordHash, role: USER_ROLES.DRIVER })
      .returning();

    const [profile] = await tx
      .insert(driverProfiles)
      .values({ userId: user.id, vehicleType: body.vehicleType, isAvailable: true })
      .returning();

    return { driver: { id: user.id, phone: user.phone, name: user.name, role: user.role }, profile };
  });

  res.status(201).json(created);
});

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
      if (
        ![
          PARENT_ORDER_STATUSES.READY_FOR_DRIVER,
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
        ].includes(order.status as typeof PARENT_ORDER_STATUSES.READY_FOR_DRIVER)
      ) {
        throw badRequest("Driver cannot be reassigned in this order stage", "INVALID_ORDER_STATE");
      }

      const stops = await tx
        .select({ id: orderStops.id })
        .from(orderStops)
        .where(eq(orderStops.parentOrderId, orderId));
      const stopIds = stops.map((s) => s.id);
      await revokePendingStopPickupOtps(tx, stopIds, { onlyUnverified: true });

      const [next] = await tx
        .update(parentOrders)
        .set({
          driverId: newDriverId,
          status:
            order.status === PARENT_ORDER_STATUSES.READY_FOR_DRIVER
              ? PARENT_ORDER_STATUSES.DRIVER_ASSIGNED
              : order.status,
          updatedAt: new Date(),
        })
        .where(eq(parentOrders.id, orderId))
        .returning();
      return next;
    });

    await emitAndPushToUser(newDriverId, "driver:assigned_order", { parentOrderId: orderId });
    res.json({ order: updated });
  },
);

adminOperationsRouter.get(
  "/settlements/preview",
  validate({ query: settlementRangeQuery }),
  async (req, res) => {
    const { from, to } = req.validatedQuery as z.infer<typeof settlementRangeQuery>;
    res.json({ preview: await computeSettlementPreview(from, to) });
  },
);

adminOperationsRouter.post(
  "/settlements/close",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: closeSettlementBody }),
  async (req, res) => {
    const { from, to, notes } = req.body as z.infer<typeof closeSettlementBody>;
    const settlement = await db.transaction(async (tx) => {
      const preview = await computeSettlementPreview(from, to);
      const [created] = await tx
        .insert(weeklySettlements)
        .values({
          ...preview,
          status: "settled",
          settledByAdminId: req.user!.id,
          settledAt: new Date(),
          notes: notes ?? null,
        })
        .returning();

      await tx
        .update(financialLedger)
        .set({ settlementId: created.id })
        .where(
          and(
            gte(financialLedger.createdAt, from),
            lte(financialLedger.createdAt, to),
            isNull(financialLedger.settlementId),
          ),
        );

      return created;
    });

    res.status(201).json({ settlement });
  },
);

adminOperationsRouter.get("/issues", async (_req, res) => {
  const issues = await db.select().from(orderIssues).orderBy(desc(orderIssues.createdAt)).limit(50);
  res.json({ issues });
});

adminOperationsRouter.patch(
  "/issues/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: updateIssueBody }),
  async (req, res) => {
    const { status, adminNote } = req.body as z.infer<typeof updateIssueBody>;
    const [updated] = await db
      .update(orderIssues)
      .set({
        status,
        adminNote: adminNote ?? null,
        resolvedByAdminId: req.user!.id,
        updatedAt: new Date(),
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
