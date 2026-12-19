import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { USER_ROLES } from "../config/constants.ts";
import { db, pool } from "./index.ts";
import {
  financialLedger,
  orderOtps,
  orderRatings,
  orderStatusHistory,
  parentOrders,
  users,
} from "./schema/index.ts";

export interface DeleteDriversResult {
  mode: "dry_run" | "apply";
  scope: "orphans" | "all";
  drivers: number;
  orderOtps: number;
  ordersLosingDriver: number;
  ledgerRowsLosingDriver: number;
  ratingsDeleted: number;
  historyRowsKept: number;
  deletedUsers: number;
}

/**
 * One-off cleanup for driver accounts that were created before a driver had to belong to a
 * shipping company. Deletes the driver accounts and the rows that would otherwise block the
 * delete, and reports what changes around them.
 *
 * Default scope is orphan drivers only (no shipping_company_id). Pass --all to wipe every
 * driver account in the database.
 *
 * What happens to the rest of the data:
 * - deleted with the driver: driver_profiles, refresh_tokens, device_tokens, delivery_addresses,
 *   store_users, carts, and any order_ratings row that names the driver.
 * - order_otps are deleted explicitly first: that column is NOT NULL with ON DELETE RESTRICT,
 *   so a driver with any OTP history cannot be deleted otherwise.
 * - kept, with the driver reference cleared: parent_orders.driver_id, financial_ledger.driver_id,
 *   financial_ledger.shipping_company_id, order_status_history.actor_user_id.
 */
export async function deleteLegacyDrivers(
  options: { apply?: boolean; all?: boolean } = {},
): Promise<DeleteDriversResult> {
  const apply = options.apply ?? false;
  const scope: DeleteDriversResult["scope"] = options.all ? "all" : "orphans";

  return db.transaction(async (tx) => {
    const driverRows = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        scope === "all"
          ? eq(users.role, USER_ROLES.DRIVER)
          : and(eq(users.role, USER_ROLES.DRIVER), isNull(users.shippingCompanyId)),
      );
    const driverIds = driverRows.map((d) => d.id);

    if (driverIds.length === 0) {
      return {
        mode: apply ? "apply" : "dry_run",
        scope,
        drivers: 0,
        orderOtps: 0,
        ordersLosingDriver: 0,
        ledgerRowsLosingDriver: 0,
        ratingsDeleted: 0,
        historyRowsKept: 0,
        deletedUsers: 0,
      };
    }

    const [otps] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(orderOtps)
      .where(inArray(orderOtps.driverId, driverIds));
    const [orders] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(parentOrders)
      .where(inArray(parentOrders.driverId, driverIds));
    const [ledger] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(financialLedger)
      .where(inArray(financialLedger.driverId, driverIds));
    const [ratings] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(orderRatings)
      .where(inArray(orderRatings.driverId, driverIds));
    const [history] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(orderStatusHistory)
      .where(inArray(orderStatusHistory.actorUserId, driverIds));

    const summary = {
      mode: apply ? ("apply" as const) : ("dry_run" as const),
      scope,
      drivers: driverIds.length,
      orderOtps: otps?.count ?? 0,
      ordersLosingDriver: orders?.count ?? 0,
      ledgerRowsLosingDriver: ledger?.count ?? 0,
      ratingsDeleted: ratings?.count ?? 0,
      historyRowsKept: history?.count ?? 0,
    };

    if (!apply) {
      return { ...summary, deletedUsers: 0 };
    }

    await tx.delete(orderOtps).where(inArray(orderOtps.driverId, driverIds));
    const deleted = await tx
      .delete(users)
      .where(inArray(users.id, driverIds))
      .returning({ id: users.id });

    return { ...summary, deletedUsers: deleted.length };
  });
}

if (import.meta.main) {
  const apply = process.argv.includes("--apply");
  const all = process.argv.includes("--all");
  deleteLegacyDrivers({ apply, all })
    .then(async (result) => {
      console.log(JSON.stringify(result, null, 2));
      await pool.end();
    })
    .catch(async (err) => {
      console.error("Driver cleanup failed:", err instanceof Error ? err.message : err);
      await pool.end();
      process.exit(1);
    });
}
