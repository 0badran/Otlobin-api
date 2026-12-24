import { and, eq, isNotNull } from "drizzle-orm";
import { USER_ROLES } from "../config/constants.ts";
import { env } from "../config/env.ts";
import { db } from "../db/index.ts";
import { shippingCompanyProfiles, users } from "../db/schema/index.ts";
import { haversineDistanceMeters } from "./geo.service.ts";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface RoadDistanceResult {
  distanceMeters: number;
  durationSeconds: number;
  source: "road" | "straight_line";
}

export interface EtaRangeMinutes {
  min: number;
  max: number;
  bufferMinutes: number;
}

export interface HeaderDeliveryTime {
  baseDeliveryMinutes: number;
  extraStopDeliveryMinutes: number;
  bufferMinutes: number;
  minMinutes: number;
  maxMinutes: number;
  source: "nearest_shipping_company" | "default_settings";
  nearestCompanyDistanceMeters: number | null;
}

interface OsrmRouteResponse {
  code?: string;
  routes?: Array<{ distance?: number; duration?: number }>;
}

interface OsrmTableResponse {
  code?: string;
  distances?: Array<Array<number | null>>;
  durations?: Array<Array<number | null>>;
}

/** Average urban delivery speed (~25 km/h) used only when the routing server is unreachable. */
const FALLBACK_SPEED_METERS_PER_SECOND = (25 * 1000) / 3600;
const CATALOG_CACHE_TTL_MS = 3 * 60 * 1000;
const CATALOG_CACHE_MAX_ENTRIES = 1000;
const TABLE_BATCH_SIZE = 50;

const catalogCache = new Map<string, { value: RoadDistanceResult; expiresAt: number }>();

function makeCacheKey(origin: LatLng, destination: LatLng): string {
  return `${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}->${destination.lat.toFixed(4)},${destination.lng.toFixed(4)}`;
}

function getCachedCatalogResult(key: string): RoadDistanceResult | null {
  const entry = catalogCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    catalogCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedCatalogResult(key: string, value: RoadDistanceResult): void {
  if (catalogCache.size >= CATALOG_CACHE_MAX_ENTRIES) {
    const oldestKey = catalogCache.keys().next().value;
    if (oldestKey !== undefined) {
      catalogCache.delete(oldestKey);
    }
  }
  catalogCache.set(key, { value, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS });
}

export function clearRoutingCache(): void {
  catalogCache.clear();
}

export function haversineFallbackResult(origin: LatLng, destination: LatLng): RoadDistanceResult {
  const distanceMeters = haversineDistanceMeters(
    origin.lat,
    origin.lng,
    destination.lat,
    destination.lng,
  );
  const durationSeconds = Math.max(60, Math.round(distanceMeters / FALLBACK_SPEED_METERS_PER_SECOND));
  return {
    distanceMeters,
    durationSeconds,
    source: "straight_line",
  };
}

/**
 * Converts actual road duration into an ETA range `[min, min + bufferMinutes]`.
 */
export function buildEtaRangeMinutes(
  durationSeconds: number,
  bufferMinutes: number,
): EtaRangeMinutes {
  const min = Math.max(1, Math.ceil(durationSeconds / 60));
  return {
    min,
    max: min + bufferMinutes,
    bufferMinutes,
  };
}

/**
 * Computes the actual road distance and driving duration between two coordinates via OSRM.
 * Never cached so live order tracking and driver GPS updates always reflect real-time positions.
 * Falls back to Haversine straight-line estimation when OSRM is unreachable or times out.
 */
export async function getRoadRoute(
  origin: LatLng,
  destination: LatLng,
): Promise<RoadDistanceResult> {
  try {
    const coords = `${origin.lng.toFixed(6)},${origin.lat.toFixed(6)};${destination.lng.toFixed(6)},${destination.lat.toFixed(6)}`;
    const url = new URL(`/route/v1/driving/${coords}`, env.ROUTING_BASE_URL);
    url.searchParams.set("overview", "false");

    const response = await fetch(url, {
      headers: {
        "User-Agent": env.GEOCODING_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(env.ROUTING_TIMEOUT_MS),
    });

    if (!response.ok) {
      return haversineFallbackResult(origin, destination);
    }

    const data = (await response.json()) as OsrmRouteResponse;
    const route = data.routes?.[0];
    if (
      data.code !== "Ok" ||
      !route ||
      typeof route.distance !== "number" ||
      !Number.isFinite(route.distance) ||
      typeof route.duration !== "number" ||
      !Number.isFinite(route.duration)
    ) {
      return haversineFallbackResult(origin, destination);
    }

    return {
      distanceMeters: Math.round(route.distance),
      durationSeconds: Math.max(60, Math.round(route.duration)),
      source: "road",
    };
  } catch {
    return haversineFallbackResult(origin, destination);
  }
}

/**
 * Computes actual road distances and durations from a single origin to many destinations in
 * batched OSRM Table API calls. Caching is disabled by default (for live tracking) and can be
 * opted into for static store/company catalog lookups.
 */
export async function getRoadDistancesFromOrigin(
  origin: LatLng,
  destinations: LatLng[],
  options: { useCache?: boolean } = {},
): Promise<RoadDistanceResult[]> {
  if (destinations.length === 0) {
    return [];
  }

  const useCache = options.useCache ?? false;
  const results: Array<RoadDistanceResult | null> = new Array(destinations.length).fill(null);
  const uncachedIndices: number[] = [];

  for (let i = 0; i < destinations.length; i++) {
    if (useCache) {
      const cached = getCachedCatalogResult(makeCacheKey(origin, destinations[i]));
      if (cached) {
        results[i] = cached;
        continue;
      }
    }
    uncachedIndices.push(i);
  }

  for (let start = 0; start < uncachedIndices.length; start += TABLE_BATCH_SIZE) {
    const batchIndices = uncachedIndices.slice(start, start + TABLE_BATCH_SIZE);
    const coordParts = [
      `${origin.lng.toFixed(6)},${origin.lat.toFixed(6)}`,
      ...batchIndices.map(
        (idx) => `${destinations[idx].lng.toFixed(6)},${destinations[idx].lat.toFixed(6)}`,
      ),
    ];

    try {
      const url = new URL(`/table/v1/driving/${coordParts.join(";")}`, env.ROUTING_BASE_URL);
      url.searchParams.set("sources", "0");
      url.searchParams.set("annotations", "distance,duration");

      const response = await fetch(url, {
        headers: {
          "User-Agent": env.GEOCODING_USER_AGENT,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(env.ROUTING_TIMEOUT_MS),
      });

      if (!response.ok) {
        for (const idx of batchIndices) {
          results[idx] = haversineFallbackResult(origin, destinations[idx]);
        }
        continue;
      }

      const data = (await response.json()) as OsrmTableResponse;
      const distRow = data.distances?.[0];
      const durRow = data.durations?.[0];

      if (data.code !== "Ok" || !Array.isArray(distRow) || !Array.isArray(durRow)) {
        for (const idx of batchIndices) {
          results[idx] = haversineFallbackResult(origin, destinations[idx]);
        }
        continue;
      }

      for (let b = 0; b < batchIndices.length; b++) {
        const idx = batchIndices[b];
        const rawDist = distRow[b + 1];
        const rawDur = durRow[b + 1];
        if (
          typeof rawDist === "number" &&
          Number.isFinite(rawDist) &&
          typeof rawDur === "number" &&
          Number.isFinite(rawDur)
        ) {
          const roadResult: RoadDistanceResult = {
            distanceMeters: Math.round(rawDist),
            durationSeconds: Math.max(60, Math.round(rawDur)),
            source: "road",
          };
          results[idx] = roadResult;
          if (useCache) {
            setCachedCatalogResult(makeCacheKey(origin, destinations[idx]), roadResult);
          }
        } else {
          results[idx] = haversineFallbackResult(origin, destinations[idx]);
        }
      }
    } catch {
      for (const idx of batchIndices) {
        results[idx] = haversineFallbackResult(origin, destinations[idx]);
      }
    }
  }

  return results.map((r, i) => r ?? haversineFallbackResult(origin, destinations[i]));
}

/**
 * Computes the initial delivery time range shown in the customer header based on the nearest
 * active shipping company's headquarters coordinates (when available), falling back to platform
 * default delivery settings otherwise.
 */
export async function computeHeaderDeliveryTime(
  coords: LatLng | null,
  settings: {
    baseDeliveryMinutes: number;
    extraStopDeliveryMinutes: number;
    deliveryTimeBufferMinutes: number;
  },
): Promise<HeaderDeliveryTime> {
  const defaultFallback: HeaderDeliveryTime = {
    baseDeliveryMinutes: settings.baseDeliveryMinutes,
    extraStopDeliveryMinutes: settings.extraStopDeliveryMinutes,
    bufferMinutes: settings.deliveryTimeBufferMinutes,
    minMinutes: settings.baseDeliveryMinutes,
    maxMinutes: settings.baseDeliveryMinutes + settings.deliveryTimeBufferMinutes,
    source: "default_settings",
    nearestCompanyDistanceMeters: null,
  };

  if (!coords) {
    return defaultFallback;
  }

  const companies = await db
    .select({
      lat: shippingCompanyProfiles.lat,
      lng: shippingCompanyProfiles.lng,
    })
    .from(shippingCompanyProfiles)
    .innerJoin(users, eq(shippingCompanyProfiles.userId, users.id))
    .where(
      and(
        eq(users.role, USER_ROLES.SHIPPING_COMPANY),
        eq(users.isActive, true),
        eq(users.isBanned, false),
        isNotNull(shippingCompanyProfiles.lat),
        isNotNull(shippingCompanyProfiles.lng),
      ),
    );

  if (companies.length === 0) {
    return defaultFallback;
  }

  const destinations: LatLng[] = companies.map((c) => ({ lat: c.lat!, lng: c.lng! }));
  const distances = await getRoadDistancesFromOrigin(coords, destinations, { useCache: true });

  let nearest = distances[0];
  for (let i = 1; i < distances.length; i++) {
    const candidate = distances[i];
    if (
      candidate.distanceMeters < nearest.distanceMeters ||
      (candidate.distanceMeters === nearest.distanceMeters &&
        candidate.durationSeconds < nearest.durationSeconds)
    ) {
      nearest = candidate;
    }
  }

  const eta = buildEtaRangeMinutes(nearest.durationSeconds, settings.deliveryTimeBufferMinutes);

  return {
    baseDeliveryMinutes: settings.baseDeliveryMinutes,
    extraStopDeliveryMinutes: settings.extraStopDeliveryMinutes,
    bufferMinutes: settings.deliveryTimeBufferMinutes,
    minMinutes: eta.min,
    maxMinutes: eta.max,
    source: "nearest_shipping_company",
    nearestCompanyDistanceMeters: nearest.distanceMeters,
  };
}
