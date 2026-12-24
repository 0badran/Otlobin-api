import { asc, eq } from "drizzle-orm";
import { PARENT_ORDER_STATUSES, type CustomerDisplayStatus } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { driverProfiles, orderStatusHistory, orderStops, stores, users } from "../../db/schema/index.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import {
  getCustomerDisplayStatus,
  getCustomerOrderOrThrow,
  isStopDropped,
} from "../../services/order-lifecycle.service.ts";
import {
  buildEtaRangeMinutes,
  getRoadDistancesFromOrigin,
  getRoadRoute,
  type EtaRangeMinutes,
  type LatLng,
} from "../../services/routing.service.ts";

const PARENT_STATUS_SET = new Set<string>(Object.values(PARENT_ORDER_STATUSES));

/**
 * Once an order reaches any of these statuses, delivery to the customer is over: driver contact
 * details, live coordinates, and distance/ETA metrics are hidden.
 */
const TERMINAL_TRACKING_STATUSES = new Set<string>([
  PARENT_ORDER_STATUSES.DELIVERED,
  PARENT_ORDER_STATUSES.CANCELLED,
  PARENT_ORDER_STATUSES.RETURNING,
  PARENT_ORDER_STATUSES.RETURNED,
]);

export function isTerminalTrackingStatus(status: string): boolean {
  return TERMINAL_TRACKING_STATUSES.has(status);
}

export interface TrackingTimelineEntry {
  displayStatus: CustomerDisplayStatus;
  at: Date;
}

export interface TrackingDriver {
  name: string;
  phone: string | null;
  lastPosition: { lat: number; lng: number; updatedAt: Date | null } | null;
}

export interface TrackingMetrics {
  distanceMode: "stores_range" | "driver_to_customer" | null;
  distanceMeters: number | null;
  distanceRangeMeters: { min: number; max: number } | null;
  etaRangeMinutes: EtaRangeMinutes | null;
}

const EMPTY_TRACKING_METRICS: TrackingMetrics = {
  distanceMode: null,
  distanceMeters: null,
  distanceRangeMeters: null,
  etaRangeMinutes: null,
};

/**
 * What the customer sees while the order is on its way: where it stands, how it got there, who is
 * carrying it, how to call them (phone only, no chat), and the live road distance / ETA range
 * appropriate for the order's current stage.
 */
export async function getCustomerOrderTracking(customerId: number, orderId: number) {
  const order = await getCustomerOrderOrThrow(db, customerId, orderId);
  const terminal = isTerminalTrackingStatus(order.status);

  const [history, driver, settings] = await Promise.all([
    db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.parentOrderId, order.id))
      .orderBy(asc(orderStatusHistory.createdAt), asc(orderStatusHistory.id)),
    order.driverId === null ? Promise.resolve(null) : loadTrackingDriver(order.driverId, terminal),
    terminal ? Promise.resolve(null) : getPlatformSettingsRow(),
  ]);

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

  const destination: LatLng = {
    lat: order.addressSnapshot.lat,
    lng: order.addressSnapshot.lng,
  };

  let trackingMetrics: TrackingMetrics = EMPTY_TRACKING_METRICS;

  if (!terminal && settings) {
    const bufferMinutes = settings.deliveryTimeBufferMinutes;
    if (driver !== null && driver.lastPosition !== null) {
      // Live driver-to-customer route (uncached).
      const route = await getRoadRoute(
        { lat: driver.lastPosition.lat, lng: driver.lastPosition.lng },
        destination,
      );
      trackingMetrics = {
        distanceMode: "driver_to_customer",
        distanceMeters: route.distanceMeters,
        distanceRangeMeters: null,
        etaRangeMinutes: buildEtaRangeMinutes(route.durationSeconds, bufferMinutes),
      };
    } else {
      // Preparing stage (or driver just assigned without first GPS fix yet):
      // compute live road distance from active stores to customer (uncached).
      trackingMetrics = await computeStoresRangeMetrics(order.id, destination, bufferMinutes);
    }
  }

  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      displayStatus: getCustomerDisplayStatus(order.status),
      estimatedDeliveryAt: order.estimatedDeliveryAt,
      destination,
    },
    timeline,
    driver,
    trackingMetrics,
  };
}

async function computeStoresRangeMetrics(
  parentOrderId: number,
  destination: LatLng,
  bufferMinutes: number,
): Promise<TrackingMetrics> {
  const stopRows = await db
    .select({
      status: orderStops.status,
      lat: stores.lat,
      lng: stores.lng,
    })
    .from(orderStops)
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .where(eq(orderStops.parentOrderId, parentOrderId));

  const activeStores = stopRows.filter((s) => !isStopDropped(s.status));
  if (activeStores.length === 0) {
    return EMPTY_TRACKING_METRICS;
  }

  if (activeStores.length === 1) {
    const route = await getRoadRoute(
      { lat: activeStores[0].lat, lng: activeStores[0].lng },
      destination,
    );
    return {
      distanceMode: "stores_range",
      distanceMeters: route.distanceMeters,
      distanceRangeMeters: { min: route.distanceMeters, max: route.distanceMeters },
      etaRangeMinutes: buildEtaRangeMinutes(route.durationSeconds, bufferMinutes),
    };
  }

  const routes = await getRoadDistancesFromOrigin(
    destination,
    activeStores.map((s) => ({ lat: s.lat, lng: s.lng })),
    { useCache: false },
  );

  let minDist = routes[0].distanceMeters;
  let maxDist = routes[0].distanceMeters;
  let maxDurationSeconds = routes[0].durationSeconds;

  for (let i = 1; i < routes.length; i++) {
    const r = routes[i];
    if (r.distanceMeters < minDist) minDist = r.distanceMeters;
    if (r.distanceMeters > maxDist) maxDist = r.distanceMeters;
    if (r.durationSeconds > maxDurationSeconds) maxDurationSeconds = r.durationSeconds;
  }

  return {
    distanceMode: "stores_range",
    distanceMeters: null,
    distanceRangeMeters: { min: minDist, max: maxDist },
    etaRangeMinutes: buildEtaRangeMinutes(maxDurationSeconds, bufferMinutes),
  };
}

/**
 * Loads the assigned driver's name, phone (for direct call only, hidden once the order ends),
 * and last reported GPS position (also hidden once the order ends).
 */
async function loadTrackingDriver(
  driverId: number,
  hideContactAndLocation: boolean,
): Promise<TrackingDriver | null> {
  const [row] = await db
    .select({
      name: users.name,
      phone: users.phone,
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

  if (hideContactAndLocation) {
    return {
      name: row.name,
      phone: null,
      lastPosition: null,
    };
  }

  return {
    name: row.name,
    phone: row.phone ?? null,
    lastPosition:
      row.currentLat !== null && row.currentLng !== null
        ? { lat: row.currentLat, lng: row.currentLng, updatedAt: row.lastLocationAt }
        : null,
  };
}
