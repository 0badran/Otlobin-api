import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { PARENT_ORDER_STATUSES } from "../config/constants.ts";
import { db } from "../db/index.ts";
import { orderStops, parentOrders, users } from "../db/schema/index.ts";
import { getPlatformSettingsRow } from "../services/cart-pricing.service.ts";
import { notifyCompanyDriverNoPickup } from "../services/notification.service.ts";

/** What the pass hands back for each order it claimed, enough to name the driver to his company. */
export interface DriverPickupNudge {
  parentOrderId: number;
  orderNumber: string;
  driverId: number;
  driverName: string;
  companyUserId: number | null;
  assignedAt: Date;
  minutesWaited: number;
}

/**
 * Claims the orders whose driver has been holding the order past the platform's nudge window
 * without collecting anything from any store, and stamps them in the same transaction so a second
 * poller cannot claim them again.
 *
 * The deadline is derived from driver_assigned_at rather than stored: the clock starts when the
 * driver is given the order, and tuning the setting then also applies to orders already assigned.
 * The stamp is the only memory the pass keeps, and a reassignment clears it, so each assignment
 * gets at most one nudge.
 */
export async function claimDriverPickupNudges(now: Date): Promise<DriverPickupNudge[]> {
  return db.transaction(async (tx) => {
    const settings = await getPlatformSettingsRow(tx);
    const cutoff = new Date(now.getTime() - settings.driverPickupNudgeMinutes * 60 * 1000);

    const claimed = await tx
      .select({
        parentOrderId: parentOrders.id,
        orderNumber: parentOrders.orderNumber,
        driverId: parentOrders.driverId,
        driverName: users.name,
        companyUserId: users.shippingCompanyId,
        assignedAt: parentOrders.driverAssignedAt,
      })
      .from(parentOrders)
      .innerJoin(users, eq(parentOrders.driverId, users.id))
      .where(
        and(
          eq(parentOrders.status, PARENT_ORDER_STATUSES.DRIVER_ASSIGNED),
          isNull(parentOrders.driverNoPickupNotifiedAt),
          lte(parentOrders.driverAssignedAt, cutoff),
          // Nothing collected yet, whatever the order's status says.
          sql`not exists (
            select 1 from ${orderStops}
            where ${orderStops.parentOrderId} = ${parentOrders.id}
              and ${orderStops.pickedUpAt} is not null
          )`,
        ),
      )
      // Lock the orders, not the drivers: two pollers must not claim the same order.
      .for("update", { skipLocked: true, of: parentOrders })
      .limit(50);

    if (claimed.length === 0) {
      return [];
    }

    await tx
      .update(parentOrders)
      .set({ driverNoPickupNotifiedAt: now })
      .where(
        inArray(
          parentOrders.id,
          claimed.map((row) => row.parentOrderId),
        ),
      );

    return claimed.map((row) => ({
      parentOrderId: row.parentOrderId,
      orderNumber: row.orderNumber,
      driverId: row.driverId as number,
      driverName: row.driverName,
      companyUserId: row.companyUserId,
      assignedAt: row.assignedAt as Date,
      minutesWaited: Math.round((now.getTime() - (row.assignedAt as Date).getTime()) / 60000),
    }));
  });
}

/**
 * One pass of the no-pickup nudge: the company hears about its driver, and that is all. No order
 * state changes, no admin alert, no reassignment.
 */
export async function processDriverPickupNudges(now: Date = new Date()): Promise<number> {
  const due = await claimDriverPickupNudges(now);
  let sent = 0;

  for (const nudge of due) {
    // A driver with no company has nobody to nudge; the order is stamped and left alone.
    if (nudge.companyUserId === null) {
      continue;
    }
    await notifyCompanyDriverNoPickup({
      companyUserId: nudge.companyUserId,
      parentOrderId: nudge.parentOrderId,
      orderNumber: nudge.orderNumber,
      driverId: nudge.driverId,
      driverName: nudge.driverName,
      assignedAt: nudge.assignedAt,
      minutesWaited: nudge.minutesWaited,
    });
    sent += 1;
  }

  return sent;
}
