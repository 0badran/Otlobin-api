import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { LEDGER_ENTRY_TYPES } from "../config/constants.ts";
import { db, pool } from "./index.ts";
import {
  financialLedger,
  orderStops,
  shippingCompanyCommissionClaims,
} from "./schema/index.ts";

export interface BackfillLegacyRow {
  ledgerId: number;
  parentOrderId: number | null;
  orderStopId: number;
  storeId: number | null;
  driverId: number | null;
  customerId: number | null;
  legacyAmountPiasters: number;
  replacementAmountPiasters: number;
  createdAt: Date;
  willInsertReversal: boolean;
}

export interface BackfillReturnLedgerResult {
  mode: "dry_run" | "apply";
  legacyRowIds: number[];
  insertedIds: number[];
  deletedIds: number[];
  rows: BackfillLegacyRow[];
}

/**
 * One-time data script converting legacy commission_reversed_return ledger entries
 * into store_payout_reversed entries using order_stops.driver_pay_store_piasters
 * while preserving original created_at timestamps.
 *
 * Refuses to run once any shipping company has submitted a commission claim, because from then on
 * commission_reversed_return is written by the return flow itself and those rows are real.
 */
export async function backfillLegacyReturnLedger(
  options: { apply?: boolean } = {},
): Promise<BackfillReturnLedgerResult> {
  const apply = options.apply ?? false;

  return db.transaction(async (tx) => {
    const [claimRow] = await tx
      .select({ cnt: sql<number>`count(*)::int` })
      .from(shippingCompanyCommissionClaims);

    if ((claimRow?.cnt ?? 0) > 0) {
      throw new Error(
        `Refusing to run backfill: shipping_company_commission_claims contains ${claimRow.cnt} row(s)`,
      );
    }

    const legacyRows = await tx
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN))
      .orderBy(asc(financialLedger.id));

    if (legacyRows.length === 0) {
      return {
        mode: apply ? "apply" : "dry_run",
        legacyRowIds: [],
        insertedIds: [],
        deletedIds: [],
        rows: [],
      };
    }

    const missingStopIds = legacyRows.filter((r) => r.orderStopId === null).map((r) => r.id);
    if (missingStopIds.length > 0) {
      throw new Error(
        `Cannot backfill commission_reversed_return rows without order_stop_id: [${missingStopIds.join(", ")}]`,
      );
    }

    const stopIds = [...new Set(legacyRows.map((r) => r.orderStopId!))];
    const stops = await tx
      .select({
        id: orderStops.id,
        driverPayStorePiasters: orderStops.driverPayStorePiasters,
        stopCode: orderStops.stopCode,
      })
      .from(orderStops)
      .where(inArray(orderStops.id, stopIds));
    const stopMap = new Map(stops.map((s) => [s.id, s]));

    const missingStops = stopIds.filter((id) => !stopMap.has(id));
    if (missingStops.length > 0) {
      throw new Error(`Referenced order_stops not found: [${missingStops.join(", ")}]`);
    }

    const existingReversals = await tx
      .select({ orderStopId: financialLedger.orderStopId })
      .from(financialLedger)
      .where(
        and(
          inArray(financialLedger.orderStopId, stopIds),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED),
        ),
      );
    const reversedStopSet = new Set(existingReversals.map((r) => r.orderStopId));

    const previewRows: BackfillLegacyRow[] = legacyRows.map((r) => {
      const stop = stopMap.get(r.orderStopId!)!;
      return {
        ledgerId: r.id,
        parentOrderId: r.parentOrderId,
        orderStopId: r.orderStopId!,
        storeId: r.storeId,
        driverId: r.driverId,
        customerId: r.customerId,
        legacyAmountPiasters: r.amountPiasters,
        replacementAmountPiasters: -stop.driverPayStorePiasters,
        createdAt: r.createdAt,
        willInsertReversal: !reversedStopSet.has(r.orderStopId!),
      };
    });

    const legacyRowIds = legacyRows.map((r) => r.id);

    if (!apply) {
      return {
        mode: "dry_run",
        legacyRowIds,
        insertedIds: [],
        deletedIds: [],
        rows: previewRows,
      };
    }

    const insertedResult = await tx.execute(sql`
      INSERT INTO financial_ledger (
        parent_order_id,
        order_stop_id,
        store_id,
        driver_id,
        customer_id,
        commission_claim_id,
        account_scope,
        entry_type,
        amount_piasters,
        note,
        created_at
      )
      SELECT DISTINCT ON (fl.order_stop_id)
        fl.parent_order_id,
        fl.order_stop_id,
        fl.store_id,
        fl.driver_id,
        fl.customer_id,
        NULL,
        'store',
        ${LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED},
        -os.driver_pay_store_piasters,
        'Backfilled store payout reversal from legacy commission_reversed_return #' || fl.id,
        fl.created_at
      FROM financial_ledger fl
      INNER JOIN order_stops os ON os.id = fl.order_stop_id
      WHERE fl.entry_type = ${LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN}
        AND NOT EXISTS (
          SELECT 1
          FROM financial_ledger ex
          WHERE ex.order_stop_id = fl.order_stop_id
            AND ex.entry_type = ${LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED}
        )
      ORDER BY fl.order_stop_id, fl.id
      RETURNING id
    `);

    const insertedIds = (insertedResult.rows as Array<{ id: number }>).map((r) => r.id);

    const deletedRows = await tx
      .delete(financialLedger)
      .where(inArray(financialLedger.id, legacyRowIds))
      .returning({ id: financialLedger.id });

    return {
      mode: "apply",
      legacyRowIds,
      insertedIds,
      deletedIds: deletedRows.map((r) => r.id),
      rows: previewRows,
    };
  });
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply");
  backfillLegacyReturnLedger({ apply })
    .then(async (result) => {
      console.log(
        JSON.stringify(
          {
            mode: result.mode,
            legacyRowIds: result.legacyRowIds,
            insertedIds: result.insertedIds,
            deletedIds: result.deletedIds,
            rows: result.rows.map((r) => ({
              ledgerId: r.ledgerId,
              orderStopId: r.orderStopId,
              legacyAmountPiasters: r.legacyAmountPiasters,
              replacementAmountPiasters: r.replacementAmountPiasters,
              createdAt: r.createdAt.toISOString(),
              willInsertReversal: r.willInsertReversal,
            })),
          },
          null,
          2,
        ),
      );
      await pool.end();
    })
    .catch(async (err) => {
      console.error("Backfill failed:", err instanceof Error ? err.message : err);
      await pool.end();
      process.exit(1);
    });
}