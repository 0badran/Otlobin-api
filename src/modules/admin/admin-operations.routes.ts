import bcrypt from "bcryptjs";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  LEDGER_ENTRY_TYPES,
  PARENT_ORDER_STATUSES,
  SETTLEMENT_CLOSE_ADVISORY_LOCK_ID,
  STORE_STAFF_ROLES,
  USER_ROLES,
  WEEKLY_SETTLEMENT_ENTRY_TYPES,
} from "../../config/constants.ts";
import { db, type DbOrTx } from "../../db/index.ts";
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
import {
  listReturnedStops,
  revokePendingStopPickupOtps,
} from "../../services/order-lifecycle.service.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  banCustomerBody,
  closeSettlementBody,
  codBlockBody,
  createDriverBody,
  createStoreBody,
  productCommissionBody,
  reassignDriverBody,
  returnsQuerySchema,
  settlementRangeQuery,
  updateIssueBody,
  updateStoreAdminBody,
} from "./admin.schema.ts";

export const adminOperationsRouter = Router();

async function findOverlappingSettlement(executor: DbOrTx, from: Date, to: Date) {
  const [existing] = await executor
    .select()
    .from(weeklySettlements)
    .where(and(lt(weeklySettlements.periodStart, to), gt(weeklySettlements.periodEnd, from)))
    .orderBy(asc(weeklySettlements.periodStart))
    .limit(1);

  if (!existing) {
    return null;
  }

  const isExactMatch =
    existing.periodStart.getTime() === from.getTime() &&
    existing.periodEnd.getTime() === to.getTime();

  return {
    type: isExactMatch
      ? ("SETTLEMENT_ALREADY_CLOSED" as const)
      : ("SETTLEMENT_PERIOD_OVERLAP" as const),
    existingSettlement: existing,
  };
}

async function findUnsettledGapBefore(executor: DbOrTx, from: Date) {
  const [oldest] = await executor
    .select({ createdAt: financialLedger.createdAt })
    .from(financialLedger)
    .where(
      and(
        isNull(financialLedger.settlementId),
        lt(financialLedger.createdAt, from),
        inArray(financialLedger.entryType, [...WEEKLY_SETTLEMENT_ENTRY_TYPES]),
      ),
    )
    .orderBy(asc(financialLedger.createdAt))
    .limit(1);

  if (!oldest) {
    return null;
  }

  return {
    type: "UNSETTLED_ENTRIES_BEFORE_FROM" as const,
    oldestUnsettledAt: oldest.createdAt,
  };
}

async function querySettleableLedgerRows(
  executor: DbOrTx,
  from: Date,
  to: Date,
  forUpdate = false,
) {
  const query = executor
    .select({
      id: financialLedger.id,
      parentOrderId: financialLedger.parentOrderId,
      entryType: financialLedger.entryType,
      amountPiasters: financialLedger.amountPiasters,
    })
    .from(financialLedger)
    .where(
      and(
        isNull(financialLedger.settlementId),
        gte(financialLedger.createdAt, from),
        lt(financialLedger.createdAt, to),
        inArray(financialLedger.entryType, [...WEEKLY_SETTLEMENT_ENTRY_TYPES]),
      ),
    )
    .orderBy(asc(financialLedger.id));

  return forUpdate ? query.for("update") : query;
}

async function aggregateSettlementMetrics(
  executor: DbOrTx,
  from: Date,
  to: Date,
  rows: Array<{
    id: number;
    parentOrderId: number | null;
    entryType: string;
    amountPiasters: number;
  }>,
) {
  const byType = new Map<string, number>();
  const distinctOrderIdSet = new Set<number>();

  for (const row of rows) {
    byType.set(row.entryType, (byType.get(row.entryType) ?? 0) + row.amountPiasters);
    if (row.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED && row.parentOrderId !== null) {
      distinctOrderIdSet.add(row.parentOrderId);
    }
  }

  const distinctOrderIds = [...distinctOrderIdSet];
  let totalOrdersCount = 0;
  let totalGrossSalesPiasters = 0;

  if (distinctOrderIds.length > 0) {
    const [orderStats] = await executor
      .select({
        ordersCount: sql<number>`count(*)::int`,
        grossSalesPiasters: sql<string>`coalesce(sum(${parentOrders.subtotalPiasters}), 0)::bigint`,
      })
      .from(parentOrders)
      .where(inArray(parentOrders.id, distinctOrderIds));

    totalOrdersCount = orderStats?.ordersCount ?? 0;
    totalGrossSalesPiasters = Number(orderStats?.grossSalesPiasters ?? 0);
  }

  const commissionAccrued = byType.get(LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED) ?? 0;
  const totalShippingDeliveryFeePiasters = byType.get(LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED) ?? 0;
  const totalCustomerDebtCollectedPiasters =
    byType.get(LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED) ?? 0;
  const netDueToPlatformPiasters =
    commissionAccrued + totalShippingDeliveryFeePiasters + totalCustomerDebtCollectedPiasters;

  return {
    periodStart: from,
    periodEnd: to,
    totalOrdersCount,
    totalGrossSalesPiasters,
    totalPlatformCommissionPiasters: commissionAccrued,
    totalShippingDeliveryFeePiasters,
    totalCustomerDebtCollectedPiasters,
    netDueToPlatformPiasters,
  };
}

async function computeSettlementPreview(from: Date, to: Date) {
  const [overlap, unsettledGap, rows] = await Promise.all([
    findOverlappingSettlement(db, from, to),
    findUnsettledGapBefore(db, from),
    querySettleableLedgerRows(db, from, to, false),
  ]);

  const summary = await aggregateSettlementMetrics(db, from, to, rows);
  const periodNotEnded = to.getTime() > Date.now();
  const hasUnsettledEntries = rows.length > 0;
  const canClose = !periodNotEnded && !overlap && !unsettledGap && hasUnsettledEntries;

  return {
    ...summary,
    hasUnsettledEntries,
    periodNotEnded,
    conflict: overlap,
    unsettledGap,
    canClose,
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
    if (to.getTime() > Date.now()) {
      throw badRequest(
        "Cannot close a settlement period that has not ended yet",
        "SETTLEMENT_PERIOD_NOT_ENDED",
      );
    }

    const settlement = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${SETTLEMENT_CLOSE_ADVISORY_LOCK_ID}::bigint)`,
      );

      const overlap = await findOverlappingSettlement(tx, from, to);
      if (overlap) {
        if (overlap.type === "SETTLEMENT_ALREADY_CLOSED") {
          throw conflict("Settlement period has already been closed", "SETTLEMENT_ALREADY_CLOSED", {
            settlement: overlap.existingSettlement,
          });
        }
        throw conflict(
          "Settlement period overlaps an existing settlement",
          "SETTLEMENT_PERIOD_OVERLAP",
          { conflictingSettlement: overlap.existingSettlement },
        );
      }

      const gap = await findUnsettledGapBefore(tx, from);
      if (gap) {
        throw conflict(
          "Unsettled ledger entries exist before the requested period start",
          "UNSETTLED_ENTRIES_BEFORE_FROM",
          { oldestUnsettledAt: gap.oldestUnsettledAt.toISOString() },
        );
      }

      const lockedRows = await querySettleableLedgerRows(tx, from, to, true);
      if (lockedRows.length === 0) {
        throw conflict(
          "No unsettled ledger entries found in the requested period",
          "NO_UNSETTLED_ENTRIES",
        );
      }

      const summary = await aggregateSettlementMetrics(tx, from, to, lockedRows);
      const [created] = await tx
        .insert(weeklySettlements)
        .values({
          ...summary,
          status: "settled",
          settledByAdminId: req.user!.id,
          settledAt: new Date(),
          notes: notes ?? null,
        })
        .returning();

      const lockedIds = lockedRows.map((r) => r.id);
      const updatedRows = await tx
        .update(financialLedger)
        .set({ settlementId: created.id })
        .where(and(inArray(financialLedger.id, lockedIds), isNull(financialLedger.settlementId)))
        .returning({ id: financialLedger.id });

      if (updatedRows.length !== lockedIds.length) {
        throw new Error(
          `Settlement ledger update mismatch: expected ${lockedIds.length}, updated ${updatedRows.length}`,
        );
      }

      return created;
    });

    res.status(201).json({ settlement });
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
