import fs from "node:fs";
import { badRequest } from "../utils/errors.ts";

export const OUT_OF_COVERAGE_MESSAGE =
  "المنطقة الحالية غير مدعومة حالياً في خدمة التوصيل";

export interface ServiceRegionInfo {
  code: string;
  name: string;
}

export interface ServiceCoverageResult {
  supported: boolean;
  region: ServiceRegionInfo | null;
  message: string | null;
}

type Position = [number, number];
type LinearRing = Position[];
type PolygonCoords = LinearRing[];
type MultiPolygonCoords = PolygonCoords[];
type BoundingBox = [minLng: number, minLat: number, maxLng: number, maxLat: number];

interface RegionFeature {
  type: "Feature";
  properties: ServiceRegionInfo & { subRegion?: string; source?: string };
  geometry:
    | { type: "Polygon"; coordinates: PolygonCoords }
    | { type: "MultiPolygon"; coordinates: MultiPolygonCoords };
}

interface RegionFeatureCollection {
  type: "FeatureCollection";
  features: RegionFeature[];
}

interface IndexedRegion {
  info: ServiceRegionInfo;
  polygons: PolygonCoords[];
  bbox: BoundingBox;
}

function isValidPosition(pos: unknown): pos is Position {
  return (
    Array.isArray(pos) &&
    pos.length >= 2 &&
    typeof pos[0] === "number" &&
    typeof pos[1] === "number" &&
    Number.isFinite(pos[0]) &&
    Number.isFinite(pos[1])
  );
}

function computeBbox(polygons: PolygonCoords[]): BoundingBox {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (const [lng, lat] of ring) {
        if (lng < minLng) minLng = lng;
        if (lat < minLat) minLat = lat;
        if (lng > maxLng) maxLng = lng;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }

  return [minLng, minLat, maxLng, maxLat];
}

function loadIndexedRegions(): IndexedRegion[] {
  const fileUrl = new URL("../data/service-regions.geojson", import.meta.url);
  const raw = JSON.parse(fs.readFileSync(fileUrl, "utf8")) as unknown;

  if (
    typeof raw !== "object" ||
    raw === null ||
    !("type" in raw) ||
    raw.type !== "FeatureCollection" ||
    !("features" in raw) ||
    !Array.isArray(raw.features)
  ) {
    throw new Error("Invalid service-regions.geojson: expected FeatureCollection");
  }

  const collection = raw as RegionFeatureCollection;
  return collection.features.map((feature, index) => {
    const props = feature.properties;
    if (!props?.code || !props?.name) {
      throw new Error(`Invalid service region properties at feature index ${index}`);
    }

    const geometry = feature.geometry;
    if (!geometry || (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon")) {
      throw new Error(`Invalid geometry type at feature index ${index}`);
    }

    const polygons: PolygonCoords[] =
      geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;

    for (const polygon of polygons) {
      for (const ring of polygon) {
        if (ring.length < 4 || !ring.every(isValidPosition)) {
          throw new Error(`Invalid polygon ring at feature index ${index}`);
        }
      }
    }

    return {
      info: {
        code: props.code,
        name: props.name,
      },
      polygons,
      bbox: computeBbox(polygons),
    };
  });
}

function isPointOnSegment(
  lng: number,
  lat: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): boolean {
  const eps = 1e-12;
  const cross = (lat - y1) * (x2 - x1) - (lng - x1) * (y2 - y1);
  if (Math.abs(cross) > eps) return false;
  return (
    lng >= Math.min(x1, x2) - eps &&
    lng <= Math.max(x1, x2) + eps &&
    lat >= Math.min(y1, y2) - eps &&
    lat <= Math.max(y1, y2) + eps
  );
}

/**
 * Ray-casting check against a single GeoJSON linear ring ([lng, lat] pairs).
 * Points lying strictly on an edge or vertex are treated as inside.
 */
function isPointInRing(lng: number, lat: number, ring: LinearRing): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];

    if (isPointOnSegment(lng, lat, xi, yi, xj, yj)) {
      return true;
    }

    const intersects =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function isPointInPolygon(lng: number, lat: number, polygon: PolygonCoords): boolean {
  const [outerRing, ...holes] = polygon;
  if (!outerRing || !isPointInRing(lng, lat, outerRing)) {
    return false;
  }
  for (const hole of holes) {
    if (isPointInRing(lng, lat, hole)) {
      return false;
    }
  }
  return true;
}

const indexedRegions = loadIndexedRegions();

/**
 * Resolves the first supported service region covering `(lat, lng)` using
 * bounding-box fast-reject followed by ray-casting point-in-polygon.
 */
export function resolveServiceRegion(lat: number, lng: number): ServiceRegionInfo | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }

  for (const region of indexedRegions) {
    const [minLng, minLat, maxLng, maxLat] = region.bbox;
    if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) {
      continue;
    }

    for (const polygon of region.polygons) {
      if (isPointInPolygon(lng, lat, polygon)) {
        return region.info;
      }
    }
  }

  return null;
}

/**
 * Returns whether `(lat, lng)` falls inside any supported delivery region.
 */
export function checkServiceCoverage(lat: number, lng: number): ServiceCoverageResult {
  const region = resolveServiceRegion(lat, lng);
  if (!region) {
    return {
      supported: false,
      region: null,
      message: OUT_OF_COVERAGE_MESSAGE,
    };
  }
  return {
    supported: true,
    region,
    message: null,
  };
}

/**
 * Ensures `(lat, lng)` lies inside a supported delivery region; otherwise throws 400 LOCATION_OUT_OF_SUPPORT.
 */
export function assertPointInServiceArea(lat: number, lng: number): ServiceRegionInfo {
  const region = resolveServiceRegion(lat, lng);
  if (!region) {
    throw badRequest(OUT_OF_COVERAGE_MESSAGE, "LOCATION_OUT_OF_SUPPORT");
  }
  return region;
}
