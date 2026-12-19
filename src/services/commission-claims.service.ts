import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import {
  CAIRO_TIMEZONE,
  COMMISSION_CLAIM_ENTRY_TYPES,
  COMMISSION_CLAIM_REVIEW_ADVISORY_LOCK_ID,
  COMMISSION_CLAIM_STATUSES,
  type CommissionClaimStatus,
  USER_ROLES,
} from "../config/constants.ts";
import { db, type DbOrTx } from "../db/index.ts";
import { financialLedger, parentOrders, shippingCompanyCommissionClaims, users } from "../db/schema/index.ts";
import { emitAndPushToAdmins, emitAndPushToUser } from "./notification.service.ts";
import { badRequest, conflict, notFound } from "../utils/errors.ts";

const CLAIM_ENTRY_TYPES = [...COMMISSION_CLAIM_ENTRY_TYPES];

/** One Cairo week: Monday 00:00 to the next Monday 00:00, as UTC instants. */
export interface CairoWeek {
  start: Date;
  end: Date;
}

/**
 * The Cairo week containing an instant. Boundaries are computed on the Cairo calendar with Temporal,
 * never by adding 7 * 24h: Egypt observes DST again since 2023, so the week that contains a clock
 * change is 167 or 169 hours long and a fixed 168 would drift the boundary.
 */
export function cairoWeekOf(instant: Date): CairoWeek {
  const zoned = Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(
    CAIRO_TIMEZONE,
  );
  const monday = zoned.toPlainDate().subtract({ days: zoned.dayOfWeek - 1 });
  return {
    start: new Date(monday.toZonedDateTime(CAIRO_TIMEZONE).epochMilliseconds),
    end: new Date(monday.add({ days: 7 }).toZonedDateTime(CAIRO_TIMEZONE).epochMilliseconds),
  };
}

/** Whole Cairo weeks between two week starts, so DST never turns a week into a fraction. */
function weeksBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / (7 * 24 * 60 * 60 * 1000)));
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === "23505";
}

export interface OutstandingRow {
  id: number;
  amountPiasters: number;
  entryType: string;
  createdAt: Date;
  parentOrderId: number | null;
}

/**
 * Every ledger row a claim would cover: commission and collected debt attributed to the company,
 * not yet claimed, optionally only up to a watermark id.
 */
export async function selectOutstandingCommissionRows(
  executor: DbOrTx,
  companyId: number,
  watermarkId?: number,
): Promise<OutstandingRow[]> {
  const conditions = [
    eq(financialLedger.shippingCompanyId, companyId),
    isNull(financialLedger.commissionClaimId),
    inArray(financialLedger.entryType, CLAIM_ENTRY_TYPES),
  ];
  if (watermarkId !== undefined) {
    conditions.push(lte(financialLedger.id, watermarkId));
  }
  return executor
    .select({
      id: financialLedger.id,
      amountPiasters: financialLedger.amountPiasters,
      entryType: financialLedger.entryType,
      createdAt: financialLedger.createdAt,
      parentOrderId: financialLedger.parentOrderId,
    })
    .from(financialLedger)
    .where(and(...conditions))
    .orderBy(asc(financialLedger.id));
}

function sumRows(rows: OutstandingRow[]): number {
  return rows.reduce((sum, row) => sum + row.amountPiasters, 0);
}

export interface WeekBreakdown {
  periodStart: Date;
  periodEnd: Date;
  amountPiasters: number;
  entryCount: number;
  ageWeeks: number;
}

/** Splits outstanding rows into Cairo weeks, oldest first. */
function breakdownByWeek(rows: OutstandingRow[], now: Date): WeekBreakdown[] {
  const currentWeekStart = cairoWeekOf(now).start;
  const buckets = new Map<string, WeekBreakdown>();
  for (const row of rows) {
    const week = cairoWeekOf(row.createdAt);
    const key = week.start.toISOString();
    const existing = buckets.get(key);
    if (existing) {
      existing.amountPiasters += row.amountPiasters;
      existing.entryCount += 1;
      continue;
    }
    buckets.set(key, {
      periodStart: week.start,
      periodEnd: week.end,
      amountPiasters: row.amountPiasters,
      entryCount: 1,
      ageWeeks: weeksBetween(week.start, currentWeekStart),
    });
  }
  return [...buckets.values()].sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime());
}

function serializeClaim(claim: typeof shippingCompanyCommissionClaims.$inferSelect) {
  return {
    id: claim.id,
    shippingCompanyId: claim.shippingCompanyId,
    periodStart: claim.periodStart,
    periodEnd: claim.periodEnd,
    amountPiasters: claim.claimedAmountPiasters,
    entryCount: claim.entryCount,
    status: claim.status,
    referenceNote: claim.referenceNote,
    submittedAt: claim.submittedAt,
    reviewedAt: claim.reviewedAt,
    rejectionReason: claim.rejectionReason,
  };
}

async function findPendingClaim(executor: DbOrTx, companyId: number) {
  const [claim] = await executor
    .select()
    .from(shippingCompanyCommissionClaims)
    .where(
      and(
        eq(shippingCompanyCommissionClaims.shippingCompanyId, companyId),
        eq(shippingCompanyCommissionClaims.status, COMMISSION_CLAIM_STATUSES.PENDING),
      ),
    )
    .orderBy(desc(shippingCompanyCommissionClaims.submittedAt))
    .limit(1);
  return claim ?? null;
}

export async function listCompanyClaims(
  companyId: number,
  filters: { status?: CommissionClaimStatus; limit: number },
) {
  const conditions = [eq(shippingCompanyCommissionClaims.shippingCompanyId, companyId)];
  if (filters.status) {
    conditions.push(eq(shippingCompanyCommissionClaims.status, filters.status));
  }
  const rows = await db
    .select()
    .from(shippingCompanyCommissionClaims)
    .where(and(...conditions))
    .orderBy(desc(shippingCompanyCommissionClaims.submittedAt))
    .limit(filters.limit);
  return rows.map(serializeClaim);
}

/**
 * What the company owes the platform right now, how it breaks down by week, and the state of its
 * claims. This is what the company dashboard shows and what it claims from.
 */
export async function getCommissionSummary(companyId: number, now: Date = new Date()) {
  const [rows, pendingClaim, recentClaims] = await Promise.all([
    selectOutstandingCommissionRows(db, companyId),
    findPendingClaim(db, companyId),
    listCompanyClaims(companyId, { limit: 5 }),
  ]);

  const byWeek = breakdownByWeek(rows, now);
  const outstandingPiasters = sumRows(rows);
  const oldest = byWeek[0] ?? null;

  return {
    outstandingPiasters,
    entryCount: rows.length,
    byWeek,
    oldestOpenWeek: oldest,
    pendingClaim: pendingClaim ? serializeClaim(pendingClaim) : null,
    canClaim: outstandingPiasters > 0 && pendingClaim === null,
    recentClaims,
  };
}

/**
 * The company declares it has paid. The server derives everything from the ledger: the amount, how
 * many rows it covers, the watermark, and the Cairo week the claim starts in. The client sends only
 * an optional reference note, so it cannot claim an amount of its own choosing.
 */
export async function submitCommissionClaim(
  companyId: number,
  actorUserId: number,
  referenceNote?: string | null,
) {
  const claim = await db.transaction(async (tx) => {
    const rows = await selectOutstandingCommissionRows(tx, companyId);
    const amountPiasters = sumRows(rows);
    if (rows.length === 0 || amountPiasters <= 0) {
      throw badRequest(
        "There is no outstanding commission to claim",
        "NO_OUTSTANDING_COMMISSION",
      );
    }

    const now = new Date();
    const oldestRow = rows[0];
    const watermark = rows[rows.length - 1];
    const periodStart = cairoWeekOf(oldestRow.createdAt).start;
    const periodEnd = cairoWeekOf(now).end;

    const [created] = await tx
      .insert(shippingCompanyCommissionClaims)
      .values({
        shippingCompanyId: companyId,
        periodStart,
        periodEnd,
        claimedAmountPiasters: amountPiasters,
        entryCount: rows.length,
        ledgerWatermarkId: watermark.id,
        status: COMMISSION_CLAIM_STATUSES.PENDING,
        referenceNote: referenceNote ?? null,
        submittedBy: actorUserId,
      })
      .returning()
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          throw conflict(
            "A claim is already waiting for review",
            "CLAIM_ALREADY_PENDING",
          );
        }
        throw error;
      });
    return created;
  });

  await emitAndPushToAdmins("admin:commission_claim_submitted", {
    claimId: claim.id,
    shippingCompanyId: claim.shippingCompanyId,
    amountPiasters: claim.claimedAmountPiasters,
    entryCount: claim.entryCount,
  });

  return serializeClaim(claim);
}

export interface ClaimFilters {
  status?: CommissionClaimStatus;
  companyId?: number;
  limit: number;
  offset: number;
}

export async function listClaims(filters: ClaimFilters) {
  const conditions = [];
  if (filters.status) {
    conditions.push(eq(shippingCompanyCommissionClaims.status, filters.status));
  }
  if (filters.companyId !== undefined) {
    conditions.push(eq(shippingCompanyCommissionClaims.shippingCompanyId, filters.companyId));
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [totalRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(shippingCompanyCommissionClaims)
    .where(where);

  const rows = await db
    .select({
      claim: shippingCompanyCommissionClaims,
      companyName: users.companyName,
      companyPhone: users.phone,
    })
    .from(shippingCompanyCommissionClaims)
    .leftJoin(users, eq(users.id, shippingCompanyCommissionClaims.shippingCompanyId))
    .where(where)
    .orderBy(desc(shippingCompanyCommissionClaims.submittedAt))
    .limit(filters.limit)
    .offset(filters.offset);

  return {
    claims: rows.map((row) => ({
      ...serializeClaim(row.claim),
      companyName: row.companyName,
      companyPhone: row.companyPhone,
    })),
    total: totalRow?.total ?? 0,
    limit: filters.limit,
    offset: filters.offset,
  };
}

/**
 * One claim with the ledger rows it covers, so the admin can check the figure against the orders
 * before accepting it. A pending claim shows the rows it would settle; a reviewed one shows the
 * rows it did settle.
 */
export async function getClaimDetail(claimId: number) {
  const [row] = await db
    .select({
      claim: shippingCompanyCommissionClaims,
      companyName: users.companyName,
      companyPhone: users.phone,
    })
    .from(shippingCompanyCommissionClaims)
    .leftJoin(users, eq(users.id, shippingCompanyCommissionClaims.shippingCompanyId))
    .where(eq(shippingCompanyCommissionClaims.id, claimId));
  if (!row) {
    throw notFound("Claim not found");
  }

  const settled = row.claim.status !== COMMISSION_CLAIM_STATUSES.PENDING;
  const entries = settled
    ? await db
        .select({
          id: financialLedger.id,
          parentOrderId: financialLedger.parentOrderId,
          orderNumber: parentOrders.orderNumber,
          entryType: financialLedger.entryType,
          amountPiasters: financialLedger.amountPiasters,
          createdAt: financialLedger.createdAt,
        })
        .from(financialLedger)
        .leftJoin(parentOrders, eq(parentOrders.id, financialLedger.parentOrderId))
        .where(eq(financialLedger.commissionClaimId, row.claim.id))
        .orderBy(asc(financialLedger.id))
    : (
        await selectOutstandingCommissionRows(
          db,
          row.claim.shippingCompanyId,
          row.claim.ledgerWatermarkId,
        )
      ).map((entry) => ({
        id: entry.id,
        parentOrderId: entry.parentOrderId,
        orderNumber: null as string | null,
        entryType: entry.entryType,
        amountPiasters: entry.amountPiasters,
        createdAt: entry.createdAt,
      }));

  return {
    claim: {
      ...serializeClaim(row.claim),
      companyName: row.companyName,
      companyPhone: row.companyPhone,
    },
    entries,
  };
}

/**
 * The admin accepts the claim, meaning the money actually arrived. The covered set is recomputed
 * and must still match the claim: if anything wrote to the ledger in between, the claim is stale and
 * the company submits a fresh one rather than settling an amount nobody verified.
 */
export async function acceptCommissionClaim(claimId: number, adminUserId: number) {
  const accepted = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${COMMISSION_CLAIM_REVIEW_ADVISORY_LOCK_ID}::bigint)`,
    );

    const [claim] = await tx
      .select()
      .from(shippingCompanyCommissionClaims)
      .where(eq(shippingCompanyCommissionClaims.id, claimId))
      .for("update");
    if (!claim) {
      throw notFound("Claim not found");
    }
    if (claim.status !== COMMISSION_CLAIM_STATUSES.PENDING) {
      throw conflict("This claim has already been reviewed", "CLAIM_NOT_PENDING", {
        status: claim.status,
      });
    }

    const rows = await selectOutstandingCommissionRows(
      tx,
      claim.shippingCompanyId,
      claim.ledgerWatermarkId,
    );
    const actualAmount = sumRows(rows);
    if (rows.length !== claim.entryCount || actualAmount !== claim.claimedAmountPiasters) {
      throw conflict(
        "The commission balance changed after this claim was submitted",
        "CLAIM_STALE",
        {
          claimedAmountPiasters: claim.claimedAmountPiasters,
          claimedEntryCount: claim.entryCount,
          currentAmountPiasters: actualAmount,
          currentEntryCount: rows.length,
        },
      );
    }

    const now = new Date();
    const settledRows = await tx
      .update(financialLedger)
      .set({ commissionClaimId: claim.id })
      .where(
        and(
          inArray(
            financialLedger.id,
            rows.map((entry) => entry.id),
          ),
          isNull(financialLedger.commissionClaimId),
        ),
      )
      .returning({ id: financialLedger.id });
    if (settledRows.length !== rows.length) {
      throw new Error(
        `Commission claim settlement mismatch: expected ${rows.length}, updated ${settledRows.length}`,
      );
    }

    const [updated] = await tx
      .update(shippingCompanyCommissionClaims)
      .set({
        status: COMMISSION_CLAIM_STATUSES.ACCEPTED,
        reviewedBy: adminUserId,
        reviewedAt: now,
        updatedAt: now,
      })
      .where(eq(shippingCompanyCommissionClaims.id, claim.id))
      .returning();
    return updated;
  });

  await emitAndPushToUser(
    accepted.shippingCompanyId,
    "commission:claim_accepted",
    {
      claimId: accepted.id,
      amountPiasters: accepted.claimedAmountPiasters,
      entryCount: accepted.entryCount,
    },
    {
      title: "Otlob In",
      body: `تم قبول مطالبة العمولة بمبلغ ${(accepted.claimedAmountPiasters / 100).toFixed(2)} جنيه`,
    },
  );

  return serializeClaim(accepted);
}

/**
 * The admin rejects the claim: the money did not arrive, so nothing settles and the amount stays
 * outstanding. The company is told why and can submit a new claim.
 */
export async function rejectCommissionClaim(claimId: number, adminUserId: number, reason: string) {
  const rejected = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${COMMISSION_CLAIM_REVIEW_ADVISORY_LOCK_ID}::bigint)`,
    );

    const [claim] = await tx
      .select()
      .from(shippingCompanyCommissionClaims)
      .where(eq(shippingCompanyCommissionClaims.id, claimId))
      .for("update");
    if (!claim) {
      throw notFound("Claim not found");
    }
    if (claim.status !== COMMISSION_CLAIM_STATUSES.PENDING) {
      throw conflict("This claim has already been reviewed", "CLAIM_NOT_PENDING", {
        status: claim.status,
      });
    }

    const now = new Date();
    const [updated] = await tx
      .update(shippingCompanyCommissionClaims)
      .set({
        status: COMMISSION_CLAIM_STATUSES.REJECTED,
        rejectionReason: reason,
        reviewedBy: adminUserId,
        reviewedAt: now,
        updatedAt: now,
      })
      .where(eq(shippingCompanyCommissionClaims.id, claim.id))
      .returning();
    return updated;
  });

  await emitAndPushToUser(
    rejected.shippingCompanyId,
    "commission:claim_rejected",
    {
      claimId: rejected.id,
      amountPiasters: rejected.claimedAmountPiasters,
      reason: rejected.rejectionReason,
    },
    {
      title: "Otlob In",
      body: `مطالبة العمولة مرفوضة: ${(rejected.claimedAmountPiasters / 100).toFixed(2)} جنيه ما زالت مستحقة`,
    },
  );

  return serializeClaim(rejected);
}

export interface CompanyOverviewRow {
  companyId: number;
  companyName: string | null;
  outstandingPiasters: number;
  outstandingEntryCount: number;
  oldestOpenWeekStart: Date | null;
  oldestOpenWeekAgeWeeks: number | null;
  pendingClaimPiasters: number;
  pendingClaimCount: number;
  acceptedInRangePiasters: number;
  acceptedInRangeCount: number;
}

/**
 * The admin overview that replaces the old settlement preview: for every company, what it owes now,
 * how old that is, what is waiting for review, and what was accepted inside the range.
 */
export async function getCommissionOverview(from: Date, to: Date, now: Date = new Date()) {
  const companies = await db
    .select({ id: users.id, name: users.companyName, phone: users.phone })
    .from(users)
    .where(eq(users.role, USER_ROLES.SHIPPING_COMPANY))
    .orderBy(asc(users.companyName));

  const outstanding = await db
    .select({
      companyId: financialLedger.shippingCompanyId,
      amountPiasters: sql<number>`coalesce(sum(${financialLedger.amountPiasters}), 0)::int`,
      entryCount: sql<number>`count(*)::int`,
      oldestAt: sql<string>`min(${financialLedger.createdAt})`,
    })
    .from(financialLedger)
    .where(
      and(
        inArray(financialLedger.entryType, CLAIM_ENTRY_TYPES),
        isNull(financialLedger.commissionClaimId),
        sql`${financialLedger.shippingCompanyId} is not null`,
      ),
    )
    .groupBy(financialLedger.shippingCompanyId);

  const pending = await db
    .select({
      companyId: shippingCompanyCommissionClaims.shippingCompanyId,
      amountPiasters: sql<number>`coalesce(sum(${shippingCompanyCommissionClaims.claimedAmountPiasters}), 0)::int`,
      claimCount: sql<number>`count(*)::int`,
    })
    .from(shippingCompanyCommissionClaims)
    .where(eq(shippingCompanyCommissionClaims.status, COMMISSION_CLAIM_STATUSES.PENDING))
    .groupBy(shippingCompanyCommissionClaims.shippingCompanyId);

  const accepted = await db
    .select({
      companyId: shippingCompanyCommissionClaims.shippingCompanyId,
      amountPiasters: sql<number>`coalesce(sum(${shippingCompanyCommissionClaims.claimedAmountPiasters}), 0)::int`,
      claimCount: sql<number>`count(*)::int`,
    })
    .from(shippingCompanyCommissionClaims)
    .where(
      and(
        eq(shippingCompanyCommissionClaims.status, COMMISSION_CLAIM_STATUSES.ACCEPTED),
        gte(shippingCompanyCommissionClaims.reviewedAt, from),
        lt(shippingCompanyCommissionClaims.reviewedAt, to),
      ),
    )
    .groupBy(shippingCompanyCommissionClaims.shippingCompanyId);

  // Commission whose delivery belongs to no company can never be claimed by anyone. It is still the
  // platform's money, so the overview names it instead of hiding it.
  const [unattributed] = await db
    .select({
      amountPiasters: sql<number>`coalesce(sum(${financialLedger.amountPiasters}), 0)::int`,
      entryCount: sql<number>`count(*)::int`,
    })
    .from(financialLedger)
    .where(
      and(
        inArray(financialLedger.entryType, CLAIM_ENTRY_TYPES),
        isNull(financialLedger.commissionClaimId),
        isNull(financialLedger.shippingCompanyId),
      ),
    );

  const outstandingByCompany = new Map(outstanding.map((row) => [row.companyId, row]));
  const pendingByCompany = new Map(pending.map((row) => [row.companyId, row]));
  const acceptedByCompany = new Map(accepted.map((row) => [row.companyId, row]));

  const rows: CompanyOverviewRow[] = companies.map((company) => {
    const owed = outstandingByCompany.get(company.id);
    const waiting = pendingByCompany.get(company.id);
    const settled = acceptedByCompany.get(company.id);
    const oldestAt = owed?.oldestAt ? new Date(owed.oldestAt) : null;
    return {
      companyId: company.id,
      companyName: company.name,
      outstandingPiasters: owed?.amountPiasters ?? 0,
      outstandingEntryCount: owed?.entryCount ?? 0,
      oldestOpenWeekStart: oldestAt ? cairoWeekOf(oldestAt).start : null,
      oldestOpenWeekAgeWeeks: oldestAt
        ? weeksBetween(cairoWeekOf(oldestAt).start, cairoWeekOf(now).start)
        : null,
      pendingClaimPiasters: waiting?.amountPiasters ?? 0,
      pendingClaimCount: waiting?.claimCount ?? 0,
      acceptedInRangePiasters: settled?.amountPiasters ?? 0,
      acceptedInRangeCount: settled?.claimCount ?? 0,
    };
  });

  return {
    period: { from, to },
    companies: rows,
    totals: {
      outstandingPiasters: rows.reduce((sum, row) => sum + row.outstandingPiasters, 0),
      pendingClaimPiasters: rows.reduce((sum, row) => sum + row.pendingClaimPiasters, 0),
      acceptedInRangePiasters: rows.reduce((sum, row) => sum + row.acceptedInRangePiasters, 0),
      unattributedOutstandingPiasters: unattributed?.amountPiasters ?? 0,
      unattributedEntryCount: unattributed?.entryCount ?? 0,
    },
  };
}
