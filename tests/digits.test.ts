import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyOtpBody } from "../src/modules/auth/auth.schema.ts";
import { homeQuery } from "../src/modules/customer/customer.schema.ts";
import { coordinatesQuery } from "../src/modules/geo/geo.schema.ts";
import { otpBody, workingHoursBody } from "../src/modules/store/store.schema.ts";
import {
  barcodeSchema,
  birthDateSchema,
  cairoDateSchema,
  egyptPhoneSchema,
  itemQuantitySchema,
  normalizeDigits,
  positiveIntIdSchema,
} from "../src/utils/validation.ts";

describe("Arabic and English digit support", () => {
  it("normalizes Arabic-Indic, Extended Arabic-Indic, and mixed digits", () => {
    assert.equal(normalizeDigits("٠١٢٣٤٥٦٧٨٩"), "0123456789");
    assert.equal(normalizeDigits("۰۱۲۳۴۵۶۷۸۹"), "0123456789");
    assert.equal(normalizeDigits("٣١٫٠٩٥"), "31.095");
    assert.equal(normalizeDigits("010١٢٣٤5678"), "01012345678");
  });

  it("accepts Egyptian phones in Arabic, English, or mixed digits", () => {
    assert.equal(egyptPhoneSchema.parse("٠١٠١٢٣٤٥٦٧٨"), "01012345678");
    assert.equal(egyptPhoneSchema.parse("01012345678"), "01012345678");
    assert.equal(egyptPhoneSchema.parse("٠١٢3456٧٨٩٠"), "01234567890");
    assert.equal(egyptPhoneSchema.safeParse("٠٢٠١٢٣٤٥٦٧٨").success, false);
  });

  it("accepts 6-digit and 4-digit OTP codes in Arabic or English digits", () => {
    const authRes = verifyOtpBody.parse({
      email: "user@example.com",
      code: "١٢٣٤٥٦",
    });
    assert.equal(authRes.code, "123456");

    const stopRes = otpBody.parse({ code: "٤٨٢٩" });
    assert.equal(stopRes.code, "4829");
    assert.equal(otpBody.parse({ code: "4829" }).code, "4829");
  });

  it("accepts barcodes, birthDates, ISO dates, and working hours in Arabic digits", () => {
    assert.equal(barcodeSchema.parse("٦٢٢١٠٠٠٠٠٠٠٠١"), "6221000000001");
    assert.equal(birthDateSchema.parse("١٩٩٥-٠٥-١٠"), "1995-05-10");
    assert.ok(cairoDateSchema.parse("٢٠٢٦-١٢-٢٦") instanceof Date);

    const hours = workingHoursBody.parse({
      hours: [{ dayOfWeek: "٢", openTime: "٠٨:٣٠", closeTime: "٢٣:٠٠", isClosedDay: false }],
    });
    assert.equal(hours.hours[0].dayOfWeek, 2);
    assert.equal(hours.hours[0].openTime, "08:30");
    assert.equal(hours.hours[0].closeTime, "23:00");
  });

  it("accepts numeric IDs, quantities, coordinates, and query limits in Arabic digits", () => {
    assert.equal(positiveIntIdSchema.parse("٢٤"), 24);
    assert.equal(positiveIntIdSchema.parse(24), 24);
    assert.equal(positiveIntIdSchema.safeParse("").success, false);

    assert.equal(itemQuantitySchema.parse("٥"), 5);

    const coords = coordinatesQuery.parse({ lat: "٣١٫٠٩٥", lng: "٣١.٣٠٣٥" });
    assert.equal(coords.lat, 31.095);
    assert.equal(coords.lng, 31.3035);

    const home = homeQuery.parse({
      lat: "٣١.٠٩٥",
      lng: "٣١.٣٠٣٥",
      storesLimit: "١٥",
      featuredLimit: "٨",
    });
    assert.equal(home.storesLimit, 15);
    assert.equal(home.featuredLimit, 8);
  });
});
