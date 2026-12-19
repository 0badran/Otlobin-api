import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RESOLUTION_MODES,
  DISCOUNT_TYPES,
  MANUAL_STORE_OVERRIDES,
} from "../../src/config/constants.ts";
import { haversineDistanceMeters } from "../../src/services/geo.service.ts";
import {
  buildAvailableOrderAnnouncement,
  buildDriverAssignmentAnnouncement,
} from "../../src/services/notification.service.ts";
import {
  computeCommissionPiasters,
  computeDeliveryFees,
  computeDiscountedUnitPrice,
  determineAutoResolutionMode,
  resolveCommissionBps,
} from "../../src/services/pricing.service.ts";
import { isStoreCurrentlyOpen } from "../../src/services/store-hours.service.ts";
import { parseCairoIsoDate } from "../../src/utils/validation.ts";

test("Pricing: discounts, hierarchical commissions (10% & 5%), and delivery fees", () => {
  const pct = computeDiscountedUnitPrice(10000, DISCOUNT_TYPES.PERCENTAGE, 20, null);
  assert.equal(pct, 8000);

  const fixed = computeDiscountedUnitPrice(10000, DISCOUNT_TYPES.FIXED, 1500, null);
  assert.equal(fixed, 8500);

  const expired = computeDiscountedUnitPrice(
    10000,
    DISCOUNT_TYPES.PERCENTAGE,
    50,
    new Date(Date.now() - 60_000),
  );
  assert.equal(expired, 10000);

  // Product override (5% = 500 bps) wins over store (8%) and category (10%)
  assert.equal(resolveCommissionBps(500, 800, 1000, 1000), 500);
  assert.equal(resolveCommissionBps(null, 800, 1000, 1000), 800);
  assert.equal(resolveCommissionBps(null, null, 1000, 1000), 1000);

  assert.equal(computeCommissionPiasters(10000, 500), 500);
  assert.equal(computeCommissionPiasters(10000, 1000), 1000);

  // Nabroh: 15 EGP base + 10 EGP per extra store (up to 45 EGP for 4 stores)
  assert.deepEqual(computeDeliveryFees(1, 1500, 1000), {
    baseDeliveryFeePiasters: 1500,
    extraStopsFeePiasters: 0,
    totalDeliveryFeePiasters: 1500,
  });
  assert.deepEqual(computeDeliveryFees(4, 1500, 1000), {
    baseDeliveryFeePiasters: 1500,
    extraStopsFeePiasters: 3000,
    totalDeliveryFeePiasters: 4500,
  });
  // Villages: 40 EGP base + 10 EGP per extra store
  assert.deepEqual(computeDeliveryFees(3, 4000, 1000), {
    baseDeliveryFeePiasters: 4000,
    extraStopsFeePiasters: 2000,
    totalDeliveryFeePiasters: 6000,
  });
});

test("Available-order announcement carries the area, the store pay and the store count only", () => {
  const snapshot = {
    areaId: 1,
    areaNameAr: "مدينة نبروه",
    zoneId: 1,
    zoneNameAr: "مدينة نبروه",
    label: "البيت",
    street: "شارع الجيش",
    lat: 31.1,
    lng: 31.2,
  };

  const announcement = buildAvailableOrderAnnouncement({
    id: 42,
    stopsCount: 3,
    totalDriverPayStoresPiasters: 19850,
    addressSnapshot: snapshot,
  });
  assert.deepEqual(Object.keys(announcement.payload).sort(), [
    "areaNameAr",
    "parentOrderId",
    "storePayPiasters",
    "storesCount",
  ]);
  assert.equal(announcement.payload.areaNameAr, "مدينة نبروه");
  // The amount is what the company pays the stores, not what the customer pays.
  assert.equal(announcement.payload.storePayPiasters, 19850);
  assert.equal(announcement.payload.storesCount, 3);
  assert.ok(announcement.body.includes("مدينة نبروه"));
  assert.ok(announcement.body.includes("198.5"));
  // No order number and no store wording in what lands on the phone.
  assert.equal(announcement.body.includes("42"), false);
  assert.equal(announcement.body.toLowerCase().includes("store"), false);

  // No area in the snapshot: fall back to the zone, then to a neutral label.
  const zoneOnly = buildAvailableOrderAnnouncement({
    id: 43,
    stopsCount: 1,
    totalDriverPayStoresPiasters: 900,
    addressSnapshot: { ...snapshot, areaNameAr: "  ", zoneNameAr: "القرى المجاورة" },
  });
  assert.equal(zoneOnly.payload.areaNameAr, "القرى المجاورة");

  const nothing = buildAvailableOrderAnnouncement({
    id: 44,
    stopsCount: 1,
    totalDriverPayStoresPiasters: 900,
    addressSnapshot: null,
  });
  assert.equal(nothing.payload.areaNameAr, "منطقة غير محددة");
});

test("Driver assignment brief carries every store, its amount and the order totals", () => {
  const stops = Array.from({ length: 4 }, (_, index) => ({
    stopId: index + 1,
    stopCode: `ORD-9-${index + 1}`,
    storeName: `محل رقم ${index + 1} لبيع المواد الغذائية`,
    storeAddress: `شارع الجيش، نبروه، الدقهلية، مدخل رقم ${index + 1}`,
    storePhone: `0100000000${index}`,
    storePayPiasters: 12345 + index,
  }));
  const brief = {
    parentOrderId: 9,
    orderNumber: "ORD-9",
    areaNameAr: "مدينة نبروه",
    storesCount: stops.length,
    stops,
    totalStorePayPiasters: stops.reduce((sum, stop) => sum + stop.storePayPiasters, 0),
    totalCustomerDuePiasters: 60000,
  };

  const announcement = buildDriverAssignmentAnnouncement(brief);
  assert.deepEqual(announcement.payload, brief);
  assert.equal(announcement.payload.stops.length, 4);
  assert.equal(announcement.payload.stops[2].storePhone, "01000000002");
  assert.equal(announcement.payload.stops[2].storePayPiasters, 12347);
  assert.ok(announcement.body.includes("ORD-9"));
  assert.ok(announcement.body.includes("4 محل"));
  assert.ok(announcement.body.includes("493.86"));
  // The push carries this as a data string, so the worst case (four stores) has to fit.
  assert.ok(JSON.stringify(announcement.payload).length < 4096);
});

test("Smart Auto-Proceed vs Auto-Cancel decision logic", () => {
  // Major drop: supermarket (350 EGP) dropped leaving bakery (15 EGP) with 40 EGP delivery -> Auto-Cancel
  const majorDrop = determineAutoResolutionMode({
    originalSubtotalPiasters: 36500,
    remainingSubtotalPiasters: 1500,
    deliveryFeePiasters: 4000,
    droppedStoreCount: 1,
    activeRemainingStopsCount: 1,
    autoProceedMinRatioPercent: 70,
    requireManualConfirmOnStoreDrop: true,
  });
  assert.equal(majorDrop, AUTO_RESOLUTION_MODES.AUTO_CANCEL);

  // Minor shortage inside same store (>=70% remaining and >= delivery fee) -> Auto-Proceed
  const minorShortage = determineAutoResolutionMode({
    originalSubtotalPiasters: 20000,
    remainingSubtotalPiasters: 18000,
    deliveryFeePiasters: 1500,
    droppedStoreCount: 0,
    activeRemainingStopsCount: 1,
    autoProceedMinRatioPercent: 70,
    requireManualConfirmOnStoreDrop: true,
  });
  assert.equal(minorShortage, AUTO_RESOLUTION_MODES.AUTO_PROCEED);
});

test("Store working hours in Africa/Cairo including cross-midnight and manual overrides", () => {
  // 2026-12-17T23:00:00+02:00 -> Thursday (day 4), 23:00 Cairo time
  const thursdayLateNight = new Date("2026-12-17T21:00:00Z");
  // 2026-12-18T01:30:00+02:00 -> Friday (day 5), 01:30 Cairo time
  const fridayAfterMidnight = new Date("2026-12-17T23:30:00Z");

  const schedule = [
    { dayOfWeek: 4, openTime: "09:00", closeTime: "02:00", isClosedDay: false },
    { dayOfWeek: 5, openTime: "13:00", closeTime: "23:00", isClosedDay: false },
  ];

  assert.equal(
    isStoreCurrentlyOpen(MANUAL_STORE_OVERRIDES.AUTO, schedule, thursdayLateNight),
    true,
  );
  assert.equal(
    isStoreCurrentlyOpen(MANUAL_STORE_OVERRIDES.AUTO, schedule, fridayAfterMidnight),
    true,
  );
  assert.equal(
    isStoreCurrentlyOpen(MANUAL_STORE_OVERRIDES.FORCE_CLOSED, schedule, thursdayLateNight),
    false,
  );
  assert.equal(
    isStoreCurrentlyOpen(MANUAL_STORE_OVERRIDES.FORCE_OPEN, [], fridayAfterMidnight),
    true,
  );
});

test("Geo service calculates accurate Haversine distance", () => {
  const zero = haversineDistanceMeters(31.189, 31.301, 31.189, 31.301);
  assert.equal(zero, 0);

  const nearby = haversineDistanceMeters(31.189, 31.301, 31.1905, 31.301);
  assert.ok(nearby > 100 && nearby < 200);
});

test("Cairo ISO date parsing handles winter, summer DST, April gap, October repeat, and rejects non-ISO", () => {
  // Winter (UTC+2)
  assert.equal(parseCairoIsoDate("2026-12-01").toISOString(), "2026-11-30T22:00:00.000Z");
  // Summer DST (UTC+3)
  assert.equal(parseCairoIsoDate("2026-07-01").toISOString(), "2026-06-30T21:00:00.000Z");
  // April spring-forward day (2026-04-24 midnight skips to 01:00+03:00 -> 2026-04-23T22:00:00Z)
  assert.equal(parseCairoIsoDate("2026-04-24").toISOString(), "2026-04-23T22:00:00.000Z");
  // Naive datetime in spring-forward gap shifts forward by 1h (00:30 -> 01:30+03:00)
  assert.equal(parseCairoIsoDate("2026-04-24T00:30:00").toISOString(), "2026-04-23T22:30:00.000Z");
  // Naive datetime in October repeated hour picks earlier (+03:00) under compatible disambiguation
  assert.equal(parseCairoIsoDate("2026-10-29T23:30:00").toISOString(), "2026-10-29T20:30:00.000Z");
  // Explicit offsets preserved
  assert.equal(
    parseCairoIsoDate("2026-12-01T00:00:00+02:00").toISOString(),
    "2026-11-30T22:00:00.000Z",
  );
  assert.equal(
    parseCairoIsoDate("2026-11-30T22:00:00.000Z").toISOString(),
    "2026-11-30T22:00:00.000Z",
  );

  // Non-ISO and invalid calendar dates rejected
  assert.throws(() => parseCairoIsoDate("12/01/2026"));
  assert.throws(() => parseCairoIsoDate("2026-12-01 00:00:00"));
  assert.throws(() => parseCairoIsoDate("2026-02-30"));
  assert.throws(() => parseCairoIsoDate("2026-02-29"));
});
