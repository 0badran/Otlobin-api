import type { AddressSnapshot } from "../db/schema/orders.ts";

export const UNKNOWN_AREA_LABEL = "منطقة غير محددة";

/**
 * The city or village an order goes to, for the pre-acceptance view a shipping company sees.
 *
 * areaNameAr is the area the customer's address actually sits in (the village or the town
 * quarter); zoneNameAr is the wider delivery zone that sets the fee ("Nearby Villages (Default)").
 * The area is the useful one for deciding whether to take the order, the zone is the fallback, and
 * a snapshot with neither gets a neutral label rather than an empty bubble on the phone.
 */
export function orderAreaLabel(snapshot: AddressSnapshot | null | undefined): string {
  const area = snapshot?.areaNameAr?.trim();
  if (area) {
    return area;
  }
  const zone = snapshot?.zoneNameAr?.trim();
  if (zone) {
    return zone;
  }
  return UNKNOWN_AREA_LABEL;
}
