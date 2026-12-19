import bcrypt from "bcryptjs";
import { alias } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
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
  shippingCompanyProfiles,
  stores,
  storeUsers,
  users,
  weeklySettlements,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { disconnectUserSockets } from "../../realtime/socket.ts";
import { emitAndPushToUser } from "../../services/notification.service.ts";
import { orderAreaLabel } from "../../utils/order-area.ts";
import {
  listReturnedStops,
  revokePendingStopPickupOtps,
} from "../../services/order-lifecycle.service.ts";
import { revokeActiveRefreshTokens } from "../auth/auth.service.ts";
import { createShippingCompanyBody } from "../shipping-company/shipping-company.schema.ts";
import { approveOrderCollection } from "../shipping-company/shipping-company.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  adminOrdersQuerySchema,
  banCustomerBody,
  closeSettlementBody,
  codBlockBody,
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
        // A carried row is older than the period on purpose, it is not a gap.
        eq(financialLedger.carryCount, 0),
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

/**
 * Ledger rows a close can see: unsettled, in the settlement entry types, created before the period
 * ends, and either created inside the period or carried here from an earlier one. Carried rows keep
 * their original created_at, so the carry flag is what brings them back.
 */
function settlementCandidateFilter(from: Date, to: Date) {
  return and(
    isNull(financialLedger.settlementId),
    lt(financialLedger.createdAt, to),
    or(gte(financialLedger.createdAt, from), gt(financialLedger.carryCount, 0)),
    inArray(financialLedger.entryType, [...WEEKLY_SETTLEMENT_ENTRY_TYPES]),
  );
}

/**
 * Ids first, then the joined detail: Postgres refuses FOR UPDATE on the nullable side of an outer
 * join, so the lock is taken on financial_ledger alone.
 */
async function selectSettlementCandidateIds(
  executor: DbOrTx,
  from: Date,
  to: Date,
  forUpdate = false,
) {
  const query = executor
    .select({ id: financialLedger.id })
    .from(financialLedger)
    .where(settlementCandidateFilter(from, to))
    .orderBy(asc(financialLedger.id));

  const rows = forUpdate ? await query.for("update") : await query;
  return rows.map((row) => row.id);
}

interface SettlementCandidate {
  id: number;
  parentOrderId: number | null;
  entryType: string;
  amountPiasters: number;
  shippingCompanyId: number | null;
  carryCount: number;
  carriedAt: Date | null;
  collectionApprovedAt: Date | null;
  orderNumber: string | null;
  deliveredAt: Date | null;
  companyName: string | null;
}

async function loadSettlementCandidates(
  executor: DbOrTx,
  ids: number[],
): Promise<SettlementCandidate[]> {
  if (ids.length === 0) {
    return [];
  }
  return executor
    .select({
      id: financialLedger.id,
      parentOrderId: financialLedger.parentOrderId,
      entryType: financialLedger.entryType,
      amountPiasters: financialLedger.amountPiasters,
      shippingCompanyId: financialLedger.shippingCompanyId,
      carryCount: financialLedger.carryCount,
      carriedAt: financialLedger.carriedAt,
      collectionApprovedAt: parentOrders.collectionApprovedAt,
      orderNumber: parentOrders.orderNumber,
      deliveredAt: parentOrders.deliveredAt,
      companyName: users.companyName,
    })
    .from(financialLedger)
    .leftJoin(parentOrders, eq(financialLedger.parentOrderId, parentOrders.id))
    .leftJoin(users, eq(financialLedger.shippingCompanyId, users.id))
    .where(inArray(financialLedger.id, ids))
    .orderBy(asc(financialLedger.id));
}

/**
 * Commission earned by a shipping company's delivery only counts once the admin approved that
 * company's collection: until then the cash has not been handed over, so the books must not say it
 * has. Commission with no company behind it (deliveries made before companies existed, or by a
 * driver who belongs to none) has nobody to hand cash over, so it settles as before.
 */
function candidateNeedsApproval(row: SettlementCandidate) {
  return (
    row.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED && row.shippingCompanyId !== null
  );
}

function classifySettlementCandidates(rows: SettlementCandidate[]) {
  const settleable: SettlementCandidate[] = [];
  const carriedForward: SettlementCandidate[] = [];
  const blocked: SettlementCandidate[] = [];

  for (const row of rows) {
    if (!candidateNeedsApproval(row) || row.collectionApprovedAt !== null) {
      settleable.push(row);
      continue;
    }
    if (row.carryCount === 0) {
      carriedForward.push(row);
    } else {
      blocked.push(row);
    }
  }

  return { settleable, carriedForward, blocked };
}

function describeHeldCandidates(rows: SettlementCandidate[]) {
  return {
    count: rows.length,
    commissionPiasters: rows.reduce((sum, row) => sum + row.amountPiasters, 0),
    orders: rows.map((row) => ({
      parentOrderId: row.parentOrderId,
      orderNumber: row.orderNumber,
      companyId: row.shippingCompanyId,
      companyName: row.companyName,
      commissionPiasters: row.amountPiasters,
      deliveredAt: row.deliveredAt,
      carriedAt: row.carriedAt,
    })),
  };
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
  const totalCustomerDebtCollectedPiasters =
    byType.get(LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED) ?? 0;
  // The delivery fee is the shipping company's revenue, not the platform's, so it never enters here.
  const netDueToPlatformPiasters = commissionAccrued + totalCustomerDebtCollectedPiasters;

  return {
    periodStart: from,
    periodEnd: to,
    totalOrdersCount,
    totalGrossSalesPiasters,
    totalPlatformCommissionPiasters: commissionAccrued,
    totalCustomerDebtCollectedPiasters,
    netDueToPlatformPiasters,
  };
}

async function computeSettlementPreview(from: Date, to: Date) {
  const [overlap, unsettledGap, candidateIds] = await Promise.all([
    findOverlappingSettlement(db, from, to),
    findUnsettledGapBefore(db, from),
    selectSettlementCandidateIds(db, from, to),
  ]);

  const candidates = await loadSettlementCandidates(db, candidateIds);
  const { settleable, carriedForward, blocked } = classifySettlementCandidates(candidates);
  const summary = await aggregateSettlementMetrics(db, from, to, settleable);
  const periodNotEnded = to.getTime() > Date.now();
  const hasUnsettledEntries = settleable.length > 0;
  const canClose =
    !periodNotEnded && !overlap && !unsettledGap && hasUnsettledEntries && blocked.length === 0;

  return {
    ...summary,
    hasUnsettledEntries,
    periodNotEnded,
    conflict: overlap,
    unsettledGap,
    // What a close would leave out and push into the next period, and what is already carried and
    // still unapproved, which blocks the close.
    carriedForward: describeHeldCandidates(carriedForward),
    blocked: describeHeldCandidates(blocked),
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

adminOperationsRouter.patch(
  "/orders/:id/approve-collection",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const order = await approveOrderCollection(req.user!.id, Number(req.params.id));
    res.json({
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        collectionConfirmedAt: order.collectionConfirmedAt,
        collectionApprovedAt: order.collectionApprovedAt,
      },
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

    const closed = await db.transaction(async (tx) => {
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

      const lockedIds = await selectSettlementCandidateIds(tx, from, to, true);
      const candidates = await loadSettlementCandidates(tx, lockedIds);
      const { settleable, carriedForward, blocked } = classifySettlementCandidates(candidates);

      // Already carried once and still unapproved: refuse and name the orders, so the admin knows
      // exactly which company owes the cash. Nothing is written.
      if (blocked.length > 0) {
        throw conflict(
          "Some commissions were already carried once and their collections are still unapproved",
          "SETTLEMENT_UNAPPROVED_COLLECTIONS_CARRIED",
          describeHeldCandidates(blocked),
        );
      }

      if (settleable.length === 0) {
        if (carriedForward.length > 0) {
          throw conflict(
            "Nothing in this period has an approved collection to settle",
            "SETTLEMENT_NOTHING_APPROVED",
            describeHeldCandidates(carriedForward),
          );
        }
        throw conflict(
          "No unsettled ledger entries found in the requested period",
          "NO_UNSETTLED_ENTRIES",
        );
      }

      const summary = await aggregateSettlementMetrics(tx, from, to, settleable);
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

      const settleableIds = settleable.map((row) => row.id);
      const updatedRows = await tx
        .update(financialLedger)
        .set({ settlementId: created.id })
        .where(and(inArray(financialLedger.id, settleableIds), isNull(financialLedger.settlementId)))
        .returning({ id: financialLedger.id });

      if (updatedRows.length !== settleableIds.length) {
        throw new Error(
          `Settlement ledger update mismatch: expected ${settleableIds.length}, updated ${updatedRows.length}`,
        );
      }

      // Mark what this close left out. The next close picks these up by carry_count, and refuses
      // if they are still unapproved by then.
      if (carriedForward.length > 0) {
        await tx
          .update(financialLedger)
          .set({
            carryCount: sql`${financialLedger.carryCount} + 1`,
            carriedAt: new Date(),
          })
          .where(
            inArray(
              financialLedger.id,
              carriedForward.map((row) => row.id),
            ),
          );
      }

      return { settlement: created, carriedForward: describeHeldCandidates(carriedForward) };
    });

    res.status(201).json(closed);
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
