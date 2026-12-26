import { env } from "../config/env.ts";

export interface ReverseGeocodeResult {
  city: string | null;
  addressText: string | null;
}

interface NominatimAddress {
  city?: string;
  town?: string;
  village?: string;
  municipality?: string;
  hamlet?: string;
  suburb?: string;
  neighbourhood?: string;
  county?: string;
  state?: string;
  region?: string;
  road?: string;
}

interface NominatimReverseResponse {
  display_name?: string;
  address?: NominatimAddress;
  error?: string;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
/** Nominatim's usage policy allows at most one request per second from a single application. */
const MIN_REQUEST_INTERVAL_MS = 1100;

const cache = new Map<string, { value: ReverseGeocodeResult; expiresAt: number }>();
let lastRequestAt = 0;

function firstNonEmpty(...values: (string | undefined)[]): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Turn device coordinates into city and address text. Returns null when the geocoder is
 * unreachable or has nothing for the point, so the form stays manual.
 */
export async function reverseGeocode(
  lat: number,
  lng: number,
): Promise<ReverseGeocodeResult | null> {
  const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const waitMs = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  lastRequestAt = Date.now();

  try {
    const url = new URL("/reverse", env.GEOCODING_BASE_URL);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("lat", lat.toFixed(6));
    url.searchParams.set("lon", lng.toFixed(6));
    url.searchParams.set("zoom", "18");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("accept-language", "ar");

    const response = await fetch(url, {
      headers: {
        "User-Agent": env.GEOCODING_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as NominatimReverseResponse;
    if (data.error || !data.address) {
      return null;
    }

    const address = data.address;
    const city = firstNonEmpty(
      address.city,
      address.town,
      address.village,
      address.municipality,
      address.hamlet,
      address.suburb,
      address.county,
    );
    const addressText = (
      firstNonEmpty(data.display_name) ??
      firstNonEmpty(
        [address.road, address.neighbourhood, address.suburb, city, address.state]
          .filter(Boolean)
          .join(", "),
      ) ??
      ""
    ).slice(0, 255);

    const value: ReverseGeocodeResult = {
      city,
      addressText: addressText || null,
    };

    if (cache.size >= CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  } catch {
    // Unreachable geocoder, timeout or malformed response: the form falls back to manual entry.
    return null;
  }
}
