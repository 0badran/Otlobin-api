import { EGYPT_GOVERNORATES, type EgyptGovernorateCode } from "../config/constants.ts";
import { env } from "../config/env.ts";

export interface ReverseGeocodeResult {
  governorate: EgyptGovernorateCode | null;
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

/** Lowercase, strip punctuation and Arabic diacritics, fold alef/ya/ta-marbuta variants. */
function normalizeName(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    .toLowerCase()
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[^a-z\u0621-\u064a]+/g, "");
}

const GOVERNORATE_BY_NAME = new Map<string, EgyptGovernorateCode>();
for (const governorate of EGYPT_GOVERNORATES) {
  for (const name of [governorate.nameEn, governorate.nameAr, ...governorate.aliases]) {
    GOVERNORATE_BY_NAME.set(normalizeName(name), governorate.code);
  }
}

const GOVERNORATE_AFFIXES = ["محافظه", "governorateof", "governorate"];

function matchGovernorate(raw: string | undefined): EgyptGovernorateCode | null {
  if (!raw) {
    return null;
  }
  let key = normalizeName(raw);
  for (const affix of GOVERNORATE_AFFIXES) {
    if (key.startsWith(affix)) {
      key = key.slice(affix.length);
    }
    if (key.endsWith(affix)) {
      key = key.slice(0, -affix.length);
    }
  }
  return GOVERNORATE_BY_NAME.get(key) ?? null;
}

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
 * Turn device coordinates into the three fields the company form shows. Returns null when the
 * geocoder is unreachable or has nothing for the point, so the form simply stays manual.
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
    url.searchParams.set("accept-language", "ar,en");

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
    const governorate =
      matchGovernorate(address.state) ??
      matchGovernorate(address.region) ??
      matchGovernorate(address.county);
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
      governorate,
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
