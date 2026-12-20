import { asc, eq } from "drizzle-orm";
import { PARENT_ORDER_STATUSES, type CustomerDisplayStatus } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { driverProfiles, orderStatusHistory, users } from "../../db/schema/index.ts";
import {
  getCustomerDisplayStatus,
  getCustomerOrderOrThrow,
} from "../../services/order-lifecycle.service.ts";

const PARENT_STATUS_SET = new Set<string>(Object.values(PARENT_ORDER_STATUSES));

export interface TrackingTimelineEntry {
  displayStatus: CustomerDisplayStatus;
  at: Date;
}

export interface TrackingDriver {
  name: string;
  lastPosition: { lat: number; lng: number; updatedAt: Date | null } | null;
}

/**
 * What the customer sees while the order is on its way: where it stands, how it got there, who is
 * carrying it and where that driver was last seen.
 *
 * The driver is a name, nothing else. His phone number, his id and his email are not part of the
 * tracking screen, so they are not part of this answer.
 */
export async function getCustomerOrderTracking(customerId: number, orderId: number) {
  const order = await getCustomerOrderOrThrow(db, customerId, orderId);

  const history = await db
    .select()
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.parentOrderId, order.id))
    .orderBy(asc(orderStatusHistory.createdAt), asc(orderStatusHistory.id));

  const timeline: TrackingTimelineEntry[] = [];
  for (const row of history) {
    // A store's own state (accepted, picked up, its own return) is not the order's state.
    if (!PARENT_STATUS_SET.has(row.toStatus)) {
      continue;
    }
    if (row.fromStatus !== null && !PARENT_STATUS_SET.has(row.fromStatus)) {
      continue;
    }
    // The wait for the stores to answer is not shown: the timeline starts at the next status.
    if (row.toStatus === PARENT_ORDER_STATUSES.AWAITING_STORES) {
      continue;
    }
    // The customer's timeline speaks the customer's statuses only: several delivery-side states
    // (ready for a driver, a driver assigned, picking up) are one status to him, so a change that
    // does not change his status is not a new entry.
    const displayStatus = getCustomerDisplayStatus(row.toStatus);
    const last = timeline[timeline.length - 1];
    if (last && last.displayStatus === displayStatus) {
      continue;
    }
    timeline.push({ displayStatus, at: row.createdAt });
  }

  const driver = order.driverId === null ? null : await loadTrackingDriver(order.driverId);

  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      displayStatus: getCustomerDisplayStatus(order.status),
      estimatedDeliveryAt: order.estimatedDeliveryAt,
    },
    timeline,
    driver,
  };
}

/**
 * The driver's last known position is the one his app reports to POST /driver/location, kept on his
 * profile row. An order is not a place, so the position belongs to the driver, not to the order.
 */
async function loadTrackingDriver(driverId: number): Promise<TrackingDriver | null> {
  const [row] = await db
    .select({
      name: users.name,
      currentLat: driverProfiles.currentLat,
      currentLng: driverProfiles.currentLng,
      lastLocationAt: driverProfiles.lastLocationAt,
    })
    .from(users)
    .leftJoin(driverProfiles, eq(driverProfiles.userId, users.id))
    .where(eq(users.id, driverId));

  if (!row) {
    return null;
  }

  return {
    name: row.name,
    lastPosition:
      row.currentLat !== null && row.currentLng !== null
        ? { lat: row.currentLat, lng: row.currentLng, updatedAt: row.lastLocationAt }
        : null,
  };
}
