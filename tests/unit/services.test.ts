import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RESOLUTION_MODES,
  DISCOUNT_TYPES,
  MANUAL_STORE_OVERRIDES,
} from "../../src/config/constants.ts";
import { haversineDistanceMeters } from "../../src/services/geo.service.ts";
import {
  computeCommissionPiasters,
  computeDeliveryFees,
  computeDiscountedUnitPrice,
  determineAutoResolutionMode,
  resolveCommissionBps,
} from "../../src/services/pricing.service.ts";
import { isStoreCurrentlyOpen } from "../../src/services/store-hours.service.ts";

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
