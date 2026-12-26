import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import express from "express";
import {
  assertPointInServiceArea,
  checkServiceCoverage,
  OUT_OF_COVERAGE_MESSAGE,
} from "../src/services/service-area.service.ts";
import { AppError } from "../src/utils/errors.ts";

describe("service-area coverage", () => {
  it("returns supported for locations inside Markaz Nabroh", () => {
    const insidePoints: Array<[string, number, number]> = [
      ["Nabroh center", 31.0949754, 31.3035054],
      ["Bahout", 31.116, 31.273],
      ["Dirin", 31.0973, 31.2666],
      ["Tira", 31.0908, 31.2432],
      ["Tabnouha", 31.1394, 31.3129],
      ["Abastou", 31.0757, 31.2391],
      ["Banoub", 31.0597, 31.2426],
    ];

    for (const [label, lat, lng] of insidePoints) {
      const res = checkServiceCoverage(lat, lng);
      assert.equal(res.supported, true, `${label} should be supported`);
      assert.equal(res.region?.code, "nabroh", `${label} region code should be nabroh`);
      assert.equal(res.message, null, `${label} message should be null`);
    }
  });

  it("returns supported for Sersaq and edge points on its polygon", () => {
    const res = checkServiceCoverage(31.072, 31.334);
    assert.equal(res.supported, true);
    assert.equal(res.region?.code, "nabroh");
    assert.equal(res.region?.name, "سرسق");
    assert.equal(res.message, null);

    // Exact boundary edge point on the Sersaq polygon
    assert.equal(checkServiceCoverage(31.062, 31.33).supported, true);
  });

  it("returns unsupported with coverage message for locations outside coverage", () => {
    const outsidePoints: Array<[string, number, number]> = [
      ["Talkha", 31.0522, 31.3732],
      ["Mansoura", 31.0409, 31.3785],
      ["Bilqas", 31.209, 31.358],
      ["El-Mahalla", 30.975, 31.1669],
      ["Cairo", 30.0444, 31.2357],
      ["Future Institute (east of Sersaq)", 31.0662, 31.3588],
    ];

    for (const [label, lat, lng] of outsidePoints) {
      const res = checkServiceCoverage(lat, lng);
      assert.equal(res.supported, false, `${label} should be unsupported`);
      assert.equal(res.region, null, `${label} region should be null`);
      assert.equal(res.message, OUT_OF_COVERAGE_MESSAGE);
    }
  });

  it("rejects swapped, invalid, and out-of-range coordinates", () => {
    const invalidPoints: Array<[number, number]> = [
      [31.3035054, 31.0949754],
      [0, 0],
      [Number.NaN, 31.3035054],
      [31.0949754, Number.POSITIVE_INFINITY],
      [95, 31.3035054],
      [31.0949754, 200],
    ];

    for (const [lat, lng] of invalidPoints) {
      const res = checkServiceCoverage(lat, lng);
      assert.equal(res.supported, false);
      assert.equal(res.region, null);
    }
  });

  it("assertPointInServiceArea throws 400 LOCATION_OUT_OF_SUPPORT outside coverage", () => {
    const region = assertPointInServiceArea(31.095, 31.3035);
    assert.equal(region.code, "nabroh");

    assert.throws(
      () => assertPointInServiceArea(31.0409, 31.3785),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, "LOCATION_OUT_OF_SUPPORT");
        assert.equal(err.message, OUT_OF_COVERAGE_MESSAGE);
        return true;
      },
    );
  });
});

describe("geo routes permissions and /check", () => {
  let baseUrl = "";
  let close: () => Promise<void>;

  before(async () => {
    process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/otlobin_test";
    process.env.JWT_ACCESS_SECRET ??= "test-access-secret-1234567890-abcdef";
    process.env.JWT_REFRESH_SECRET ??= "test-refresh-secret-1234567890-abcdef";

    const [{ geoRouter }, { errorHandler }] = await Promise.all([
      import("../src/modules/geo/index.ts"),
      import("../src/middlewares/error.middleware.ts"),
    ]);

    const app = express();
    app.use("/api/v1/geo", geoRouter);
    app.use(errorHandler);

    await new Promise<void>((resolve) => {
      const server = app.listen(0, () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected TCP server address");
        }
        baseUrl = `http://127.0.0.1:${address.port}`;
        close = () =>
          new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));
        resolve();
      });
    });
  });

  after(async () => {
    await close();
  });

  it("allows public GET /api/v1/geo/check inside and outside coverage", async () => {
    const insideRes = await fetch(`${baseUrl}/api/v1/geo/check?lat=31.095&lng=31.3035`);
    assert.equal(insideRes.status, 200);
    const insideBody = (await insideRes.json()) as Record<string, unknown>;
    assert.equal(insideBody.supported, true);
    assert.equal(insideBody.message, null);

    const outsideRes = await fetch(`${baseUrl}/api/v1/geo/check?lat=31.0409&lng=31.3785`);
    assert.equal(outsideRes.status, 200);
    const outsideBody = (await outsideRes.json()) as Record<string, unknown>;
    assert.equal(outsideBody.supported, false);
    assert.equal(outsideBody.region, null);
    assert.equal(outsideBody.message, OUT_OF_COVERAGE_MESSAGE);
  });

  it("validates query coordinates on GET /api/v1/geo/check", async () => {
    const res = await fetch(`${baseUrl}/api/v1/geo/check?lat=999&lng=31.3`);
    assert.equal(res.status, 400);
  });

  it("does not expose removed GET /api/v1/geo/governorates", async () => {
    const res = await fetch(`${baseUrl}/api/v1/geo/governorates`);
    assert.equal(res.status, 404);
  });
});
