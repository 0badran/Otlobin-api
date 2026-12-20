import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test, { after, before } from "node:test";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { createApp } from "../../src/app.ts";
import {
  COMMISSION_CLAIM_ENTRY_TYPES,
  LEDGER_ENTRY_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  USER_ROLES,
} from "../../src/config/constants.ts";
import { backfillLegacyReturnLedger } from "../../src/db/backfill-return-ledger.ts";
import { db, pool } from "../../src/db/index.ts";
import {
  carts,
  deliveryAreas,
  deliveryZones,
  financialLedger,
  masterProducts,
  masterProductVariants,
  orderItemSubstitutions,
  orderItems,
  orderOtps,
  orderRatings,
  orderStatusHistory,
  orderStops,
  parentOrders,
  platformSettings,
  products,
  productImages,
  productVariants,
  storeCategories,
  stores,
  storeWorkingHours,
  storeUsers,
  shippingCompanyCommissionClaims,
  users,
} from "../../src/db/schema/index.ts";
import { errorHandler } from "../../src/middlewares/error.middleware.ts";
import { seedDatabase } from "../../src/db/seed.ts";
import { claimDriverPickupNudges } from "../../src/jobs/driver-pickup-nudge.job.ts";
import { processPendingSlaEscalations } from "../../src/jobs/sla-escalation.job.ts";
import { purgeArchivedProducts } from "../../src/jobs/archived-product-purge.job.ts";
import { processStoreReliability } from "../../src/jobs/store-reliability.job.ts";
import {
  clearTestNotifications,
  getTestNotifications,
  getTestOtpForPhone,
} from "../../src/services/notification.service.ts";
import { hashOtp } from "../../src/services/otp.service.ts";
import { buildCartPreview } from "../../src/services/cart-pricing.service.ts";
import { userCanAccessOrder } from "../../src/realtime/socket.ts";

const app = createApp();

/**
 * Fixtures that need a settled balance write the settlement directly: one accepted claim per company
 * covering every row it still owes, exactly what acceptance does, without walking the company and
 * admin endpoints for every order. The claim flow itself is covered by the commission-claims test
 * and the shipping-company tests.
 */
async function settleAllOutstandingCommission() {
  const rows = await db
    .select({
      id: financialLedger.id,
      companyId: financialLedger.shippingCompanyId,
      amountPiasters: financialLedger.amountPiasters,
      createdAt: financialLedger.createdAt,
    })
    .from(financialLedger)
    .where(
      and(
        inArray(financialLedger.entryType, [...COMMISSION_CLAIM_ENTRY_TYPES]),
        isNull(financialLedger.commissionClaimId),
        sql`${financialLedger.shippingCompanyId} is not null`,
      ),
    );

  const byCompany = new Map<number, typeof rows>();
  for (const row of rows) {
    const companyId = row.companyId as number;
    byCompany.set(companyId, [...(byCompany.get(companyId) ?? []), row]);
  }

  for (const [companyId, companyRows] of byCompany) {
    const amount = companyRows.reduce((sum, row) => sum + row.amountPiasters, 0);
    if (amount <= 0) {
      continue;
    }
    const oldest = companyRows[0];
    const [claim] = await db
      .insert(shippingCompanyCommissionClaims)
      .values({
        shippingCompanyId: companyId,
        periodStart: oldest.createdAt,
        periodEnd: new Date(oldest.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000),
        claimedAmountPiasters: amount,
        entryCount: companyRows.length,
        ledgerWatermarkId: companyRows[companyRows.length - 1].id,
        status: "accepted",
        submittedBy: companyId,
        reviewedBy: companyId,
        reviewedAt: new Date(),
      })
      .returning();
    await db
      .update(financialLedger)
      .set({ commissionClaimId: claim.id })
      .where(
        inArray(
          financialLedger.id,
          companyRows.map((row) => row.id),
        ),
      );
  }
}


let adminToken = "";
let nabrohAreaId = 0;
let villageAreaId = 0;
let bakeryCategoryId = 0;
let supermarketCategoryId = 0;
let attaraCategoryId = 0;
let produceCategoryId = 0;

let bakeryStoreId = 0;
let bakeryStaffToken = "";
let bakeryVariantId = 0;

let bakeryAltStoreId = 0;
let bakeryAltToken = "";
let bakeryAltVariantId = 0;

let supermarketStoreId = 0;
let supermarketStaffToken = "";
let milkVariantId = 0;      // 10% commission
let sugarVariantId = 0;     // 5% commission override
let unavailableVariantId = 0;

let attaraStoreId = 0;
let attaraStaffToken = "";
let pepper10VariantId = 0;
let pepper20VariantId = 0;

let produceStoreId = 0;
let produceVariantId = 0;

let fifthStoreVariantId = 0;

let driver1Token = "";
let driver1Phone = "";
let driver1Id = 0;
let driver2Token = "";
let driver3Token = "";
let driver3Id = 0;
let fixtureCompanyToken = "";
let fixtureCompanyId = 0;
let fixtureCompany2Token = "";

async function loginStaff(phone: string, password: string): Promise<string> {
  const res = await request(app).post("/api/v1/auth/staff/login").send({ phone, password });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.accessToken as string;
}

async function loginCustomer(phone: string, name?: string) {
  const sendRes = await request(app).post("/api/v1/auth/customer/send-otp").send({ phone });
  assert.equal(sendRes.status, 200, JSON.stringify(sendRes.body));
  const code = getTestOtpForPhone(phone);
  assert.ok(code, "Expected test OTP in store");
  const verifyRes = await request(app)
    .post("/api/v1/auth/customer/verify-otp")
    .send({ phone, code, name });
  assert.equal(verifyRes.status, 200, JSON.stringify(verifyRes.body));
  return verifyRes.body as {
    accessToken: string;
    refreshToken: string;
    user: { id: number; phone: string; name: string; role: string; unpaidDebtPiasters: number };
  };
}

/**
 * The platform's own numbers are no longer on a customer response, so a test that checks them reads
 * the row itself.
 */
/**
 * Field names that belong to the platform, the stores or the delivery side, and never to the customer.
 * A customer response is checked against this list at every depth rather than field by field, so a
 * spread that creeps back in fails a test instead of shipping.
 */
const INTERNAL_FIELDS = [
  "commissionPiasters",
  "commissionRateBps",
  "commissionRateBpsSnapshot",
  "driverPayStorePiasters",
  "totalDriverPayStoresPiasters",
  "totalPlatformCommissionPiasters",
  "customerId",
  "driverId",
  "driverAssignedAt",
  "driverNoPickupNotifiedAt",
  "selfCancelLockedAt",
  "collectionConfirmedAt",
  "collectionConfirmedBy",
  "slaDeadlineAt",
  "storeViewedAt",
  "reminder1mSentAt",
  "reminder3mSentAt",
  "replacementAttempt",
  "isOutOfGeofence",
  "arrivalDistanceMeters",
  "cancelReasonCode",
  "customerResolutionPending",
];

function collectKeys(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectKeys(item, into);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      collectKeys(child, into);
    }
  }
}

/** The raw parent status is internal even though a stop's own status is still shown. */
function assertNoRawOrderStatus(order: Record<string, unknown>, label: string): void {
  assert.equal("status" in order, false, `${label} still hands over the raw parent status`);
}

function assertNoInternalFields(body: unknown, label: string): void {
  const keys = new Set<string>();
  collectKeys(body, keys);
  const leaked = INTERNAL_FIELDS.filter((field) => keys.has(field));
  assert.deepEqual(leaked, [], `${label} still hands over ${leaked.join(", ")}`);
}

async function orderRowById(orderId: number) {
  const [row] = await db.select().from(parentOrders).where(eq(parentOrders.id, orderId));
  assert.ok(row, `order ${orderId} should exist`);
  return row;
}

async function stopRowById(stopId: number) {
  const [row] = await db.select().from(orderStops).where(eq(orderStops.id, stopId));
  assert.ok(row, `stop ${stopId} should exist`);
  return row;
}

before(async () => {
  await fs.rm("/tmp/otlob-in-test-uploads", { recursive: true, force: true });
  await db.execute(
    sql`TRUNCATE TABLE shipping_company_commission_claims, financial_ledger RESTART IDENTITY`,
  );
  await seedDatabase();
  adminToken = await loginStaff("01000000001", "Admin@123456");

  // Reset platform settings to clean defaults for test suite
  await request(app)
    .patch("/api/v1/admin/settings")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      minOrderEnabled: false,
      minOrderAmountPiasters: 5000,
      maxOrderEnabled: false,
      maxOrderAmountPiasters: null,
      extraStoreFeePiasters: 1000,
      maxStoresPerOrder: 4,
      showDeliveryFeeBeforeCart: false,
      autoBanFailedCodThreshold: 2,
      geofenceSoftMeters: 200,
      geofenceHardMeters: 3000,
    });

  const areasRes = await request(app).get("/api/v1/customer/delivery-areas");
  assert.equal(areasRes.status, 200);
  const nabrohArea = areasRes.body.areas.find((a: { nameEn: string }) => a.nameEn === "Nabroh City");
  const villageArea = areasRes.body.areas.find((a: { nameEn: string }) => a.nameEn === "Nearby Villages");
  nabrohAreaId = nabrohArea.id;
  villageAreaId = villageArea.id;

  const catsRes = await request(app).get("/api/v1/customer/categories");
  const cats = catsRes.body.categories as Array<{ id: number; slug: string }>;
  bakeryCategoryId = cats.find((c) => c.slug === "bakeries")!.id;
  supermarketCategoryId = cats.find((c) => c.slug === "supermarkets")!.id;
  attaraCategoryId = cats.find((c) => c.slug === "attara")!.id;
  produceCategoryId = cats.find((c) => c.slug === "fruits-vegetables")!.id;

  const suffix = String(Date.now()).slice(-6);
  const mkPhone = (prefix: string) => `${prefix}${suffix}`.slice(0, 11);

  // Create 5 stores (including 2 bakeries to test alternatives sorted by ratingAvg)
  const createBakery = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: bakeryCategoryId,
      name: "مخبز الأمل",
      phone: mkPhone("01011"),
      addressText: "شارع بورسعيد، نبروه",
      lat: 31.189,
      lng: 31.301,
      ownerName: "صاحب مخبز الأمل",
      ownerPhone: mkPhone("01012"),
      ownerPassword: "Password@123",
    });
  assert.equal(createBakery.status, 201, JSON.stringify(createBakery.body));
  bakeryStoreId = createBakery.body.store.id;
  bakeryStaffToken = await loginStaff(createBakery.body.ownerUser.phone, "Password@123");

  const createBakeryAlt = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: bakeryCategoryId,
      name: "مخبز النخبة",
      phone: mkPhone("01013"),
      addressText: "شارع البحر، نبروه",
      lat: 31.19,
      lng: 31.302,
      ownerName: "صاحب مخبز النخبة",
      ownerPhone: mkPhone("01014"),
      ownerPassword: "Password@123",
    });
  bakeryAltStoreId = createBakeryAlt.body.store.id;
  bakeryAltToken = await loginStaff(createBakeryAlt.body.ownerUser.phone, "Password@123");
  await db.update(stores).set({ ratingAvg: 4.9, ratingCount: 25 }).where(eq(stores.id, bakeryAltStoreId));

  const createSupermarket = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: supermarketCategoryId,
      name: "سوبر ماركت البركة",
      phone: mkPhone("01015"),
      addressText: "ميدان نبروه",
      lat: 31.1895,
      lng: 31.3015,
      ownerName: "صاحب البركة",
      ownerPhone: mkPhone("01016"),
      ownerPassword: "Password@123",
    });
  supermarketStoreId = createSupermarket.body.store.id;
  supermarketStaffToken = await loginStaff(createSupermarket.body.ownerUser.phone, "Password@123");

  const createAttara = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: attaraCategoryId,
      name: "عطارة الشفاء",
      phone: mkPhone("01017"),
      addressText: "شارع السوق، نبروه",
      lat: 31.1885,
      lng: 31.3005,
      ownerName: "صاحب الشفاء",
      ownerPhone: mkPhone("01018"),
      ownerPassword: "Password@123",
    });
  attaraStoreId = createAttara.body.store.id;
  attaraStaffToken = await loginStaff(createAttara.body.ownerUser.phone, "Password@123");

  const createProduce = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: produceCategoryId,
      name: "خضار الفلاح",
      phone: mkPhone("01019"),
      addressText: "نبروه",
      lat: 31.188,
      lng: 31.3,
      ownerName: "صاحب الفلاح",
      ownerPhone: mkPhone("01021"),
      ownerPassword: "Password@123",
    });
  produceStoreId = createProduce.body.store.id;
  const produceStaffToken = await loginStaff(createProduce.body.ownerUser.phone, "Password@123");

  // 5th store for max 4 stores cart limit test
  const createFifth = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: produceCategoryId,
      name: "فاكهة النيل",
      phone: mkPhone("01022"),
      addressText: "نبروه",
      lat: 31.191,
      lng: 31.303,
      ownerName: "صاحب النيل",
      ownerPhone: mkPhone("01023"),
      ownerPassword: "Password@123",
    });
  const fifthToken = await loginStaff(createFifth.body.ownerUser.phone, "Password@123");

  // Add products: bakery (custom), bakeryAlt (with matching item), supermarket (10% + 5%), attara (amount packs), produce
  const bProd = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({
      name: "عيش فينو بلدي",
      unitType: "pack",
      variants: [{ label: "كيس 5 أرغفة", unitType: "pack", pricePiasters: 1500 }],
    });
  bakeryVariantId = bProd.body.variants[0].id;

  const bAltProd = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${bakeryAltToken}`)
    .send({
      name: "عيش فينو بلدي",
      unitType: "pack",
      variants: [{ label: "كيس 5 أرغفة", unitType: "pack", pricePiasters: 2000 }],
    });
  bakeryAltVariantId = bAltProd.body.variants[0].id;

  // Lookup master milk via barcode scan!
  const scanMilk = await request(app)
    .get("/api/v1/store/catalog/barcode/6221000000001")
    .set("Authorization", `Bearer ${supermarketStaffToken}`);
  assert.equal(scanMilk.status, 200);
  assert.equal(scanMilk.body.source, "master_catalog");

  const smMilk = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({
      masterProductId: scanMilk.body.masterProduct.id,
      name: scanMilk.body.masterProduct.nameAr,
      unitType: "pack",
      variants: [{ label: "عبوة 1 لتر", unitType: "pack", pricePiasters: 5000 }],
    });
  milkVariantId = smMilk.body.variants[0].id;

  const smSugar = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({
      name: "سكر أبيض 1 كجم",
      unitType: "pack",
      variants: [{ label: "1 كجم", unitType: "pack", pricePiasters: 4000 }],
    });
  sugarVariantId = smSugar.body.variants[0].id;
  // Admin sets 5% (500 bps) commission on sugar in supermarket
  await request(app)
    .patch(`/api/v1/admin/products/${smSugar.body.product.id}/commission`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ commissionBpsOverride: 500 });

  const smUnavailable = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({
      name: "صنف غير متاح",
      unitType: "piece",
      isAvailable: false,
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 2000, isAvailable: false }],
    });
  unavailableVariantId = smUnavailable.body.variants[0].id;

  // Attara: amount_pack variants ("بـ 10 جنيه", "بـ 20 جنيه")
  const attProd = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${attaraStaffToken}`)
    .send({
      name: "فلفل أسمر مطحون",
      unitType: "amount_pack",
      variants: [
        { label: "بـ 10 جنيه", unitType: "amount_pack", pricePiasters: 1000 },
        { label: "بـ 20 جنيه", unitType: "amount_pack", pricePiasters: 2000 },
      ],
    });
  pepper10VariantId = attProd.body.variants[0].id;
  pepper20VariantId = attProd.body.variants[1].id;

  const prodItem = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${produceStaffToken}`)
    .send({
      name: "طماطم بلدي",
      unitType: "kg",
      variants: [{ label: "1 كجم", unitType: "kg", pricePiasters: 2000 }],
    });
  produceVariantId = prodItem.body.variants[0].id;

  const fifthProd = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${fifthToken}`)
    .send({
      name: "موز بلدي",
      unitType: "kg",
      variants: [{ label: "1 كجم", unitType: "kg", pricePiasters: 2500 }],
    });
  fifthStoreVariantId = fifthProd.body.variants[0].id;

  // A shipping company owns every driver; it creates them with name + phone, phone is the password
  const companyRes = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Fixture Logistics",
      companyName: "Fixture Logistics",
      phone: mkPhone("01110"),
      password: "Company@123456",
    });
  assert.equal(companyRes.status, 201);
  fixtureCompanyId = companyRes.body.company.id as number;
  fixtureCompanyToken = await loginStaff(mkPhone("01110"), "Company@123456");

  const d1 = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${fixtureCompanyToken}`)
    .send({ name: "سائق أول", phone: mkPhone("01111") });
  assert.equal(d1.status, 201);
  driver1Id = d1.body.driver.id as number;
  driver1Phone = d1.body.driver.phone;
  driver1Token = await loginStaff(driver1Phone, driver1Phone);

  const d2 = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${fixtureCompanyToken}`)
    .send({ name: "سائق تاني", phone: mkPhone("01112") });
  assert.equal(d2.status, 201);
  driver2Token = await loginStaff(d2.body.driver.phone, d2.body.driver.phone);

  // A second company with its own driver, for the race over one order.
  const company2Res = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Fixture Rival",
      companyName: "Fixture Rival",
      phone: mkPhone("01113"),
      password: "Company@123456",
    });
  assert.equal(company2Res.status, 201);
  fixtureCompany2Token = await loginStaff(mkPhone("01113"), "Company@123456");

  const d3 = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${fixtureCompany2Token}`)
    .send({ name: "سائق تالت", phone: mkPhone("01114") });
  assert.equal(d3.status, 201);
  driver3Id = d3.body.driver.id as number;
  driver3Token = await loginStaff(d3.body.driver.phone, d3.body.driver.phone);

  // Availability is the company's call, and a new driver starts off duty. Put the fixtures on duty
  // so the assignment tests exercise the flow rather than the availability gate.
  for (const [companyToken, driverId] of [
    [fixtureCompanyToken, driver1Id],
    [fixtureCompany2Token, driver3Id],
  ] as Array<[string, number]>) {
    const on = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ isAvailable: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  }
});

after(async () => {
  await fs.rm("/tmp/otlob-in-test-uploads", { recursive: true, force: true });
  await pool.end();
});

test("Delivery fee hidden before cart, dynamic categories, image upload sharp/5MB", async () => {
  const areasHidden = await request(app).get("/api/v1/customer/delivery-areas");
  assert.equal(areasHidden.status, 200);
  assert.equal(areasHidden.body.showDeliveryFeeBeforeCart, false);
  assert.equal(areasHidden.body.areas[0].baseDeliveryFeePiasters, undefined);

  const storesHidden = await request(app).get("/api/v1/customer/stores");
  assert.equal(storesHidden.status, 200);
  assert.equal(storesHidden.body.stores[0].baseDeliveryFeePiasters, undefined);

  // Admin adds a new dynamic category (Pharmacies)
  const slug = `pharmacies-${Date.now()}`;
  const addCat = await request(app)
    .post("/api/v1/admin/categories")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      slug,
      nameAr: "صيدليات",
      nameEn: "Pharmacies",
      defaultCommissionBps: 800,
    });
  assert.equal(addCat.status, 201);

  const cats = await request(app).get("/api/v1/customer/categories");
  assert.ok(cats.body.categories.some((c: { slug: string }) => c.slug === slug));

  // Sharp image upload & compression on product
  const validPng = await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 20, g: 160, b: 80 } },
  })
    .png()
    .toBuffer();

  const bProducts = await request(app)
    .get("/api/v1/store/products")
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  const prodId = bProducts.body.products[0].id;

  const uploadRes = await request(app)
    .post(`/api/v1/store/products/${prodId}/images`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .attach("images", validPng, { filename: "bread.png", contentType: "image/png" });
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadRes.body));
  assert.match(uploadRes.body.images[0].imageUrl, /\.webp$/);

  // Reject non-image upload
  const badUpload = await request(app)
    .post(`/api/v1/store/products/${prodId}/images`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .attach("images", Buffer.from("not-an-image"), {
      filename: "evil.txt",
      contentType: "text/plain",
    });
  assert.equal(badUpload.status, 400);
});

test("Cart limits, mixed 10%/5% commission, Village 40+10 delivery fee, and Admin minOrder toggle", async () => {
  const customerPhone = `012${String(Date.now()).slice(-8)}`;
  const cust = await loginCustomer(customerPhone, "عميل نبروه");

  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: villageAreaId,
      label: "البيت",
      street: "الشارع الرئيسي",
      lat: 31.21,
      lng: 31.32,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201);

  // Reject unavailable item
  const unavailRes = await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: unavailableVariantId, quantity: 1 });
  assert.equal(unavailRes.status, 400);

  // Add from 4 different stores
  for (const variantId of [bakeryVariantId, milkVariantId, sugarVariantId, pepper20VariantId, produceVariantId]) {
    const r = await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId, quantity: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  // 5th store rejected
  const fifthRes = await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: fifthStoreVariantId, quantity: 1 });
  assert.equal(fifthRes.status, 400);
  assert.equal(fifthRes.body.error.code, "MAX_STORES_EXCEEDED");

  // Preview cart: Village 40 EGP + 3 extra stores (30 EGP) = 70 EGP delivery
  // Subtotal: bakery 15 + milk 50 + sugar 40 + pepper 20 + produce 20 = 145 EGP (14500 piasters)
  // Commission: bakery 150 + milk 500 (10%) + sugar 200 (5%!) + pepper 200 + produce 200 = 1250 piasters
  const cartRes = await request(app)
    .get("/api/v1/cart")
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(cartRes.status, 200);
  assert.equal(cartRes.body.cart.stopsCount, 4);
  assert.equal(cartRes.body.cart.subtotalPiasters, 14500);
  assert.equal(cartRes.body.cart.deliveryFeeBreakdown.totalDeliveryFeePiasters, 7000);
  // The math still holds, checked on the preview the service builds; the customer's copy of the cart
  // no longer carries the platform's cut or the store's payout.
  const preview = await buildCartPreview(db, cust.user.id);
  assert.equal(preview.totalPlatformCommissionPiasters, 1250);
  assert.equal(preview.totalDriverPayStoresPiasters, 13250);
  assert.equal(cartRes.body.cart.totalPlatformCommissionPiasters, undefined);
  assert.equal(cartRes.body.cart.totalDriverPayStoresPiasters, undefined);
  assert.equal(cartRes.body.cart.stores[0].commissionPiasters, undefined);
  assert.equal(cartRes.body.cart.stores[0].items[0].commissionPiasters, undefined);

  // Admin enables minOrder=200 EGP temporarily -> checkout blocked -> then disables it
  await request(app)
    .patch("/api/v1/admin/settings")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ minOrderEnabled: true, minOrderAmountPiasters: 20000 });

  const blockedCheckout = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId: addrRes.body.address.id });
  assert.equal(blockedCheckout.status, 400);
  assert.equal(blockedCheckout.body.error.code, "MIN_ORDER_NOT_MET");

  await request(app)
    .patch("/api/v1/admin/settings")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ minOrderEnabled: false });

  await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);
});

test("Multi-Stop full lifecycle: Shortage, Store Replacement, Concurrency, Soft Geofence, Pickup OTP & Settlement", async () => {
  const customerPhone = `012${String(Date.now() + 1).slice(-8)}`;
  const cust = await loginCustomer(customerPhone, "عميل متكامل");

  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "الشغل",
      street: "نبروه المركز",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  const addressId = addrRes.body.address.id;

  // Add Bakery (15 EGP) + Supermarket Milk (50 EGP) + Supermarket Sugar (40 EGP)
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: milkVariantId, quantity: 1 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: sugarVariantId, quantity: 1 });

  const checkoutRes = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId });
  assert.equal(checkoutRes.status, 201, JSON.stringify(checkoutRes.body));
  const orderId = checkoutRes.body.order.id as number;
  const stops = checkoutRes.body.stops as Array<{ id: number; storeId: number }>;
  const bakeryStop = stops.find((s) => s.storeId === bakeryStoreId)!;
  const smStop = stops.find((s) => s.storeId === supermarketStoreId)!;

  // The supermarket answers first. The sugar is a fifth of its stop, well under half, so the item is
  // refunded under the order's checkout preference and the rest of the stop is accepted.
  const smBoard = await request(app)
    .get("/api/v1/store/stops")
    .set("Authorization", `Bearer ${supermarketStaffToken}`);
  const smStopBoard = smBoard.body.stops.find((s: { id: number }) => s.id === smStop.id);
  const sugarItem = smStopBoard.items.find((i: { variantId: number }) => i.variantId === sugarVariantId);

  const partialAccept = await request(app)
    .post(`/api/v1/store/stops/${smStop.id}/accept`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({ unavailableItems: [{ orderItemId: sugarItem.id }] });
  assert.equal(partialAccept.status, 200, JSON.stringify(partialAccept.body));
  assert.equal(partialAccept.body.order.status, "awaiting_stores");
  assert.equal(partialAccept.body.order.stopsCount, 2);

  // The item is off the bill and the product is marked unavailable at the store.
  const [sugarVarRow] = await db
    .select({ productId: productVariants.productId })
    .from(productVariants)
    .where(eq(productVariants.id, sugarVariantId));
  const [sugarProdRow] = await db
    .select()
    .from(products)
    .where(eq(products.id, sugarVarRow.productId));
  assert.equal(sugarProdRow.isAvailable, false);
  await db.update(products).set({ isAvailable: true }).where(eq(products.id, sugarProdRow.id));

  // The bakery accepts in full: every stop has now answered, so the order is ready for a driver.
  const acceptBakery = await request(app)
    .post(`/api/v1/store/stops/${bakeryStop.id}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({});
  assert.equal(acceptBakery.status, 200, JSON.stringify(acceptBakery.body));
  assert.equal(acceptBakery.body.order.status, "ready_for_driver");

  // Customer sees unified preparing_order
  const custPrep = await request(app)
    .get(`/api/v1/orders/${orderId}`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(custPrep.body.order.displayStatus, "preparing_order");

  // Concurrency: two companies race to take the same order. The row lock lets exactly one win.
  const [c1Acc, c2Acc] = await Promise.all([
    request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id }),
    request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompany2Token}`)
      .send({ driverId: driver3Id }),
  ]);
  const statuses = [c1Acc.status, c2Acc.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = c1Acc.status === 200 ? c2Acc : c1Acc;
  assert.equal(loser.body.error.code, "ORDER_ALREADY_ASSIGNED");
  const winningDriverToken = c1Acc.status === 200 ? driver1Token : driver3Token;

  // Hard geofence blocks >3km arrival
  const farArrive = await request(app)
    .post(`/api/v1/driver/stops/${bakeryStop.id}/arrive`)
    .set("Authorization", `Bearer ${winningDriverToken}`)
    .send({ lat: 31.5, lng: 31.5 });
  assert.equal(farArrive.status, 400);
  assert.equal(farArrive.body.error.code, "OUT_OF_GEOFENCE_HARD");

  // Soft geofence (~400m) succeeds with warning flag and returns 4-digit OTP
  const arriveBakery = await request(app)
    .post(`/api/v1/driver/stops/${bakeryStop.id}/arrive`)
    .set("Authorization", `Bearer ${winningDriverToken}`)
    .send({ lat: 31.1935, lng: 31.302 });
  assert.equal(arriveBakery.status, 200, JSON.stringify(arriveBakery.body));
  assert.equal(arriveBakery.body.isOutOfGeofence, true);
  const otp1 = arriveBakery.body.pickupCode as string;
  assert.match(otp1, /^\d{4}$/);

  // Wrong OTP rejected
  const wrongOtp = await request(app)
    .post(`/api/v1/store/stops/${bakeryStop.id}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: otp1 === "0000" ? "1111" : "0000" });
  assert.equal(wrongOtp.status, 400);

  // Valid OTP verifies first stop -> locks customer self-cancel immediately!
  const verify1 = await request(app)
    .post(`/api/v1/store/stops/${bakeryStop.id}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: otp1 });
  assert.equal(verify1.status, 200);
  assert.equal(verify1.body.allPickedUp, false);
  assert.ok(verify1.body.order.selfCancelLockedAt);

  const lockedCancel = await request(app)
    .post(`/api/v1/orders/${orderId}/cancel`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(lockedCancel.status, 403);
  assert.equal(lockedCancel.body.error.code, "SELF_CANCEL_LOCKED");

  // Second stop arrival & verification -> transitions parent to out_for_delivery
  const arriveSm = await request(app)
    .post(`/api/v1/driver/stops/${smStop.id}/arrive`)
    .set("Authorization", `Bearer ${winningDriverToken}`)
    .send({ lat: 31.1895, lng: 31.3015 });
  assert.equal(arriveSm.status, 200);
  assert.equal(arriveSm.body.isOutOfGeofence, false);

  const verify2 = await request(app)
    .post(`/api/v1/store/stops/${smStop.id}/verify-pickup`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({ code: arriveSm.body.pickupCode });
  assert.equal(verify2.status, 200);
  assert.equal(verify2.body.allPickedUp, true);
  assert.equal(verify2.body.order.status, "out_for_delivery");

  // Driver completes delivery
  const deliverRes = await request(app)
    .post(`/api/v1/driver/orders/${orderId}/deliver`)
    .set("Authorization", `Bearer ${winningDriverToken}`);
  assert.equal(deliverRes.status, 200);
  assert.equal(deliverRes.body.order.status, "delivered");

  // The commission accrued on the delivery is what the company owes the platform, and the delivery
  // fee is not part of it.
  const [accruedCommission] = await db
    .select()
    .from(financialLedger)
    .where(
      and(
        eq(financialLedger.parentOrderId, orderId),
        eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED),
      ),
    );
  assert.ok(accruedCommission);
  assert.ok(accruedCommission.amountPiasters > 0);
  assert.equal(accruedCommission.shippingCompanyId, fixtureCompanyId);
});

test("Store response flow: answers, replacement, shortage preferences, item windows and the cancel cut-off", async (t) => {
  const base = String(Date.now()).slice(-7);
  const phone = (prefix: string, n: number) => `${prefix}${base}${n}`.slice(0, 11);

  const category = await request(app)
    .post("/api/v1/admin/categories")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      slug: `resp-${base}`,
      nameAr: "اختبار الردود",
      nameEn: "Response test",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 90,
      isActive: true,
    });
  assert.equal(category.status, 201, JSON.stringify(category.body));
  const categoryId = category.body.category.id as number;

  let storeSeq = 0;
  const makeStore = async (name: string) => {
    storeSeq += 1;
    const created = await request(app)
      .post("/api/v1/admin/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        categoryId,
        name,
        phone: phone("010", storeSeq),
        addressText: "شارع بورسعيد، نبروه",
        lat: 31.19,
        lng: 31.3,
        ownerName: `صاحب ${name}`,
        ownerPhone: phone("011", storeSeq),
        ownerPassword: "Password@123",
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return {
      storeId: created.body.store.id as number,
      token: await loginStaff(created.body.ownerUser.phone, "Password@123"),
    };
  };

  const makeProduct = async (token: string, name: string, pricePiasters: number) => {
    const created = await request(app)
      .post("/api/v1/store/products")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name,
        unitType: "piece",
        variants: [{ label: "قطعة", unitType: "piece", pricePiasters }],
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.variants[0].id as number;
  };

  // The store that answers, a replacement that charges the same, and a store that charges more than
  // the customer agreed to and so can never replace anything.
  const answering = await makeStore("متجر الرد");
  const samePrice = await makeStore("متجر البديل");
  const dearer = await makeStore("متجر الغالي");

  const vMain = await makeProduct(answering.token, "صنف أساسي", 1000);
  const vSmall = await makeProduct(answering.token, "صنف صغير", 300);
  const vUnique = await makeProduct(answering.token, "صنف خاص", 500);
  const vCheapSub = await makeProduct(answering.token, "بديل أرخص", 700);
  const vDearSub = await makeProduct(answering.token, "بديل أغلى", 1500);
  const vSamePrice = await makeProduct(samePrice.token, "صنف أساسي", 1000);
  const vDearer = await makeProduct(dearer.token, "صنف أساسي", 2000);

  const restoreCatalogue = async () => {
    await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, answering.storeId));
    await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, samePrice.storeId));
    await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, dearer.storeId));
  };

  let customerSeq = 0;
  const makeOrder = async (
    preference: "substitute" | "refund" | "ask",
    items: Array<{ variantId: number; quantity?: number }>,
  ) => {
    customerSeq += 1;
    const cust = await loginCustomer(phone("015", customerSeq), "عميل الردود");
    const addr = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({
        areaId: nabrohAreaId,
        label: "البيت",
        street: "شارع الجيش",
        lat: 31.189,
        lng: 31.301,
        isDefault: true,
      });
    for (const item of items) {
      const added = await request(app)
        .post("/api/v1/cart/items")
        .set("Authorization", `Bearer ${cust.accessToken}`)
        .send({ variantId: item.variantId, quantity: item.quantity ?? 1 });
      assert.equal(added.status, 200, JSON.stringify(added.body));
    }
    const co = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addr.body.address.id, substitutionPreference: preference });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    return {
      orderId: co.body.order.id as number,
      stops: co.body.stops as Array<{ id: number; storeId: number }>,
      token: cust.accessToken as string,
    };
  };

  const stopItems = async (stopId: number, token: string) => {
    const board = await request(app)
      .get("/api/v1/store/stops")
      .set("Authorization", `Bearer ${token}`);
    const stop = board.body.stops.find((row: { id: number }) => row.id === stopId);
    return stop.items as Array<{ id: number; variantId: number; totalPricePiasters: number }>;
  };

  const accept = async (stopId: number, token: string, unavailableItems: unknown[] = []) =>
    request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${token}`)
      .send({ unavailableItems });

  const orderDetail = async (orderId: number, token: string) => {
    const res = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set("Authorization", `Bearer ${token}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body as {
      order: Record<string, unknown> & { displayStatus: string; stopsCount: number; totalCustomerDuePiasters: number };
      pendingItemDecisions: Array<{ substitutionId: number; options: string[] }>;
      stops: Array<{ id: number; storeId: number; status: string; subtotalPiasters: number }>;
    };
  };

  await t.test("an empty answer accepts the whole stop", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }]);
    const res = await accept(order.stops[0].id, answering.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.order.status, "ready_for_driver");
    const detail = await orderDetail(order.orderId, order.token);
    assert.equal(detail.stops[0].subtotalPiasters, 1000);
    assert.equal(detail.stops[0].status, "accepted");
  });

  await t.test("a partial answer under half refunds the missing item", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }, { variantId: vSmall }]);
    const items = await stopItems(order.stops[0].id, answering.token);
    const small = items.find((item) => item.variantId === vSmall)!;

    const res = await accept(order.stops[0].id, answering.token, [{ orderItemId: small.id }]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.order.status, "ready_for_driver");

    const detail = await orderDetail(order.orderId, order.token);
    assert.equal(detail.stops[0].status, "accepted");
    assert.equal(detail.stops[0].subtotalPiasters, 1000);
    assert.equal(detail.pendingItemDecisions.length, 0);
    await restoreCatalogue();
  });

  await t.test("half the stop or more is a rejection, and the same items move to another store", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }]);
    const items = await stopItems(order.stops[0].id, answering.token);

    const res = await accept(order.stops[0].id, answering.token, [{ orderItemId: items[0].id }]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.rejected, true);
    assert.equal(res.body.order.status, "awaiting_stores");

    const detail = await orderDetail(order.orderId, order.token);
    const rejected = detail.stops.find((stop) => stop.id === order.stops[0].id)!;
    assert.equal(rejected.status, "rejected");
    assert.equal((await stopRowById(rejected.id)).cancelReasonCode, "store_rejected");
    const replacement = detail.stops.find((stop) => stop.storeId === samePrice.storeId)!;
    assert.ok(replacement, "the same-price store took the stop over");
    assert.equal(replacement.status, "awaiting_store");
    assert.equal((await stopRowById(replacement.id)).replacementAttempt, 1);
    assert.equal(replacement.subtotalPiasters, 1000);

    const accepted = await accept(replacement.id, samePrice.token);
    assert.equal(accepted.body.order.status, "ready_for_driver");
    await restoreCatalogue();
  });

  await t.test("a dearer store never replaces the one that failed", async () => {
    const order = await makeOrder("refund", [
      { variantId: vMain },
      { variantId: vSamePrice },
    ]);
    const s1 = order.stops.find((stop) => stop.storeId === answering.storeId)!;
    const s2 = order.stops.find((stop) => stop.storeId === samePrice.storeId)!;

    const rejected = await request(app)
      .post(`/api/v1/store/stops/${s1.id}/reject`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({ reason: "خلص الفرن" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.replaced, false);
    assert.equal(rejected.body.order.status, "awaiting_stores");
    assert.equal(rejected.body.order.stopsCount, 1);

    const detail = await orderDetail(order.orderId, order.token);
    assert.equal(detail.stops.filter((stop) => stop.storeId === dearer.storeId).length, 0);

    const accepted = await accept(s2.id, samePrice.token);
    assert.equal(accepted.body.order.status, "ready_for_driver");
  });

  await t.test("when no store carries the item the part comes off and the order dies with it", async () => {
    const order = await makeOrder("refund", [{ variantId: vUnique }]);
    const rejected = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/reject`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({ reason: "غير متوفر" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.replaced, false);
    assert.equal(rejected.body.order.status, "cancelled");
    assert.equal(rejected.body.order.totalCustomerDuePiasters, 0);
    assert.ok(rejected.body.order.cancelReason);
    await restoreCatalogue();
  });

  await t.test("a dearer substitute is charged to the store, not the customer", async () => {
    const order = await makeOrder("substitute", [{ variantId: vMain }]);
    await accept(order.stops[0].id, answering.token);
    const items = await stopItems(order.stops[0].id, answering.token);

    const shortage = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/report-shortage`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({
        unavailableItems: [{ orderItemId: items[0].id, substituteVariantId: vDearSub }],
      });
    assert.equal(shortage.status, 200, JSON.stringify(shortage.body));

    const [item] = await db.select().from(orderItems).where(eq(orderItems.id, items[0].id));
    assert.equal(item.isSubstituted, true);
    assert.equal(item.finalUnitPricePiasters, 1000);
    assert.equal(item.totalPricePiasters, 1000);

    const [decision] = await db
      .select()
      .from(orderItemSubstitutions)
      .where(eq(orderItemSubstitutions.orderItemId, items[0].id));
    assert.equal(decision.status, "applied");
    assert.equal(decision.substituteUnitPricePiasters, 1500);
    assert.equal(decision.chargedUnitPricePiasters, 1000);
    await restoreCatalogue();
  });

  await t.test("a cheaper substitute is refunded to the customer", async () => {
    const order = await makeOrder("substitute", [{ variantId: vMain }]);
    await accept(order.stops[0].id, answering.token);
    const items = await stopItems(order.stops[0].id, answering.token);

    const shortage = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/report-shortage`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({
        unavailableItems: [{ orderItemId: items[0].id, substituteVariantId: vCheapSub }],
      });
    assert.equal(shortage.status, 200, JSON.stringify(shortage.body));

    const [item] = await db.select().from(orderItems).where(eq(orderItems.id, items[0].id));
    assert.equal(item.finalUnitPricePiasters, 700);
    assert.equal(item.totalPricePiasters, 700);
    await restoreCatalogue();
  });

  await t.test("the ask preference asks once, and the answer is honoured", async () => {
    const order = await makeOrder("ask", [{ variantId: vMain }]);
    await accept(order.stops[0].id, answering.token);
    const items = await stopItems(order.stops[0].id, answering.token);

    const shortage = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/report-shortage`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({
        unavailableItems: [{ orderItemId: items[0].id, substituteVariantId: vCheapSub }],
      });
    assert.equal(shortage.status, 200, JSON.stringify(shortage.body));

    const detail = await orderDetail(order.orderId, order.token);
    assert.equal(detail.pendingItemDecisions.length, 1);
    assert.deepEqual(detail.pendingItemDecisions[0].options, ["substitute", "refund"]);

    const answer = await request(app)
      .post(`/api/v1/orders/${order.orderId}/substitutions/${detail.pendingItemDecisions[0].substitutionId}`)
      .set("Authorization", `Bearer ${order.token}`)
      .send({ action: "substitute" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));

    const [item] = await db.select().from(orderItems).where(eq(orderItems.id, items[0].id));
    assert.equal(item.isSubstituted, true);
    assert.equal(item.finalUnitPricePiasters, 700);
    await restoreCatalogue();
  });

  await t.test("ten minutes of silence refunds the item and the order carries on", async () => {
    const order = await makeOrder("ask", [{ variantId: vMain }, { variantId: vSmall }]);
    await accept(order.stops[0].id, answering.token);
    const items = await stopItems(order.stops[0].id, answering.token);
    const small = items.find((item) => item.variantId === vSmall)!;

    const shortage = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/report-shortage`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({
        unavailableItems: [{ orderItemId: small.id, substituteVariantId: vCheapSub }],
      });
    assert.equal(shortage.status, 200, JSON.stringify(shortage.body));

    const pass = await processPendingSlaEscalations(new Date(Date.now() + 11 * 60 * 1000));
    assert.ok(pass.expiredItemDecisions >= 1);

    const [item] = await db.select().from(orderItems).where(eq(orderItems.id, small.id));
    assert.equal(item.isRemovedByStore, true);
    const detail = await orderDetail(order.orderId, order.token);
    assert.equal(detail.stops[0].subtotalPiasters, 1000);
    assert.equal(detail.order.displayStatus, "preparing_order");
    await restoreCatalogue();
  });

  await t.test("the answer stops at handover, and the item refunds itself there", async () => {
    const order = await makeOrder("ask", [{ variantId: vMain }, { variantId: vSmall }]);
    await accept(order.stops[0].id, answering.token);
    const items = await stopItems(order.stops[0].id, answering.token);
    const small = items.find((item) => item.variantId === vSmall)!;

    const shortage = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/report-shortage`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({
        unavailableItems: [{ orderItemId: small.id, substituteVariantId: vCheapSub }],
      });
    assert.equal(shortage.status, 200, JSON.stringify(shortage.body));
    const detail = await orderDetail(order.orderId, order.token);
    const substitutionId = detail.pendingItemDecisions[0].substitutionId;

    const assigned = await request(app)
      .post(`/api/v1/shipping-company/orders/${order.orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

    const arrived = await request(app)
      .post(`/api/v1/driver/stops/${order.stops[0].id}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.19, lng: 31.3 });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.body));

    const picked = await request(app)
      .post(`/api/v1/store/stops/${order.stops[0].id}/verify-pickup`)
      .set("Authorization", `Bearer ${answering.token}`)
      .send({ code: arrived.body.pickupCode });
    assert.equal(picked.status, 200, JSON.stringify(picked.body));

    const late = await request(app)
      .post(`/api/v1/orders/${order.orderId}/substitutions/${substitutionId}`)
      .set("Authorization", `Bearer ${order.token}`)
      .send({ action: "substitute" });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error.code, "SUBSTITUTION_WINDOW_CLOSED");

    const [decision] = await db
      .select()
      .from(orderItemSubstitutions)
      .where(eq(orderItemSubstitutions.id, substitutionId));
    assert.equal(decision.status, "refunded");

    const [payout] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, order.stops[0].id),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_CASH),
        ),
      );
    assert.equal(payout.amountPiasters, 900);
    await restoreCatalogue();
  });

  await t.test("a store's part can be cancelled before the pickup, not after it", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }, { variantId: vSamePrice }]);
    const s1 = order.stops.find((stop) => stop.storeId === answering.storeId)!;
    const s2 = order.stops.find((stop) => stop.storeId === samePrice.storeId)!;
    await accept(s1.id, answering.token);
    await accept(s2.id, samePrice.token);

    const cancelled = await request(app)
      .post(`/api/v1/orders/${order.orderId}/stops/${s1.id}/cancel`)
      .set("Authorization", `Bearer ${order.token}`);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.order.displayStatus, "preparing_order");
    assert.equal(cancelled.body.order.stopsCount, 1);

    // The store that had prepared is still owed what it prepared, and the platform earned its cut.
    const owed = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, s1.id),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_OWED),
        ),
      );
    assert.equal(owed.length, 1);
    assert.equal(owed[0].amountPiasters, 900);
    const commission = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, s1.id),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED),
        ),
      );
    assert.equal(commission.length, 1);
    assert.equal(commission[0].amountPiasters, 100);

    const assigned = await request(app)
      .post(`/api/v1/shipping-company/orders/${order.orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

    const arrived = await request(app)
      .post(`/api/v1/driver/stops/${s2.id}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.19, lng: 31.3 });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.body));
    const picked = await request(app)
      .post(`/api/v1/store/stops/${s2.id}/verify-pickup`)
      .set("Authorization", `Bearer ${samePrice.token}`)
      .send({ code: arrived.body.pickupCode });
    assert.equal(picked.status, 200, JSON.stringify(picked.body));

    const tooLate = await request(app)
      .post(`/api/v1/orders/${order.orderId}/stops/${s2.id}/cancel`)
      .set("Authorization", `Bearer ${order.token}`);
    assert.equal(tooLate.status, 409, JSON.stringify(tooLate.body));
    assert.equal(tooLate.body.error.code, "GOODS_ALREADY_PICKED_UP");
  });

  await t.test("cancelling the whole order still pays the store that prepared", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }]);
    await accept(order.stops[0].id, answering.token);

    const cancelled = await request(app)
      .post(`/api/v1/orders/${order.orderId}/cancel`)
      .set("Authorization", `Bearer ${order.token}`);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.order.displayStatus, "cancelled");

    const owed = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, order.stops[0].id),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_OWED),
        ),
      );
    assert.equal(owed.length, 1);
    assert.equal(owed[0].amountPiasters, 900);
  });

  await t.test("the one-minute reminder skips a store that opened the order, and the warning lands at three minutes", async () => {
    const unopened = await makeOrder("refund", [{ variantId: vMain }]);
    const opened = await makeOrder("refund", [{ variantId: vMain }]);

    const view = await request(app)
      .get(`/api/v1/store/stops/${opened.stops[0].id}`)
      .set("Authorization", `Bearer ${answering.token}`);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.ok(view.body.stop.storeViewedAt);

    const minute = await processPendingSlaEscalations(new Date(Date.now() + 65 * 1000));
    assert.ok(minute.reminders1m >= 1);

    const [unopenedRow] = await db
      .select()
      .from(orderStops)
      .where(eq(orderStops.id, unopened.stops[0].id));
    assert.ok(unopenedRow.reminder1mSentAt, "a store that has not looked is reminded");
    const [openedRow] = await db
      .select()
      .from(orderStops)
      .where(eq(orderStops.id, opened.stops[0].id));
    assert.equal(openedRow.reminder1mSentAt, null, "a store that opened the order is not reminded");

    const warn = await processPendingSlaEscalations(new Date(Date.now() + 3.2 * 60 * 1000));
    assert.ok(warn.deadlineWarnings >= 1);
    const [warnedUnopened] = await db
      .select()
      .from(orderStops)
      .where(eq(orderStops.id, unopened.stops[0].id));
    assert.ok(warnedUnopened.reminder3mSentAt);
    // The warning is about the deadline, so it goes out whether or not the store has opened the stop.
    const [warnedOpened] = await db
      .select()
      .from(orderStops)
      .where(eq(orderStops.id, opened.stops[0].id));
    assert.ok(warnedOpened.reminder3mSentAt);

    // Both reminders are once only.
    const again = await processPendingSlaEscalations(new Date(Date.now() + 3.5 * 60 * 1000));
    assert.equal(
      again.deadlineWarnings,
      0,
      "a warning already sent is not sent again",
    );

    // Clean up the two stops this step created so the window test below starts from a known state.
    for (const orderId of [unopened.orderId, opened.orderId]) {
      await request(app)
        .post(`/api/v1/orders/${orderId}/cancel`)
        .set("Authorization", `Bearer ${unopened.token}`);
    }
  });

  await t.test("the store window is five minutes and silence is a rejection", async () => {
    const order = await makeOrder("refund", [{ variantId: vMain }]);
    const pass = await processPendingSlaEscalations(new Date(Date.now() + 5.5 * 60 * 1000));
    assert.ok(pass.rejectedStops >= 1);

    const detail = await orderDetail(order.orderId, order.token);
    const timedOut = detail.stops.find((stop) => stop.id === order.stops[0].id)!;
    assert.equal(timedOut.status, "rejected");
    assert.equal((await stopRowById(timedOut.id)).cancelReasonCode, "store_rejected");
    const replacement = detail.stops.find((stop) => stop.storeId === samePrice.storeId);
    assert.ok(replacement, "the same-price store was found without asking anyone");
    assert.equal(detail.order.displayStatus, "awaiting_stores");

    const accepted = await accept(replacement.id, samePrice.token);
    assert.equal(accepted.body.order.status, "ready_for_driver");
    await restoreCatalogue();
  });
});

test("Store reliability: refusals and missed windows over a week, one admin notice per store", async (t) => {
  const base = String(Date.now()).slice(-7);
  const phone = (prefix: string, n: number) => `${prefix}${base}${n}`.slice(0, 11);

  const category = await request(app)
    .post("/api/v1/admin/categories")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      slug: `reliab-${base}`,
      nameAr: "اختبار الاعتمادية",
      nameEn: "Reliability test",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 91,
      isActive: true,
    });
  assert.equal(category.status, 201, JSON.stringify(category.body));
  const categoryId = category.body.category.id as number;

  let seq = 0;
  const makeStore = async (name: string) => {
    seq += 1;
    const created = await request(app)
      .post("/api/v1/admin/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        categoryId,
        name,
        phone: phone("010", seq),
        addressText: "نبروه",
        lat: 31.19,
        lng: 31.3,
        ownerName: `صاحب ${name}`,
        ownerPhone: phone("011", seq),
        ownerPassword: "Password@123",
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.store.id as number;
  };

  const badStoreId = await makeStore("متجر متعثر");
  const busyStoreId = await makeStore("متجر كبير");
  const shortStoreId = await makeStore("متجر ناقص");

  const [zone] = await db.select().from(deliveryZones).limit(1);
  const [area] = await db.select().from(deliveryAreas).limit(1);
  const [someCustomer] = await db.select().from(users).where(eq(users.role, "customer")).limit(1);

  /**
   * The history the pass reads: real stops with their reason codes, written straight in so the window
   * and the counts can be exact. Every stop here is a week old at most, which is what the pass looks at.
   */
  const seedHistory = async (
    storeId: number,
    counts: { lost?: number; short?: number; fine?: number },
    createdAt = new Date(Date.now() - 60 * 60 * 1000),
  ) => {
    const rows: Array<{ code: string | null; status: string }> = [
      ...Array.from({ length: counts.lost ?? 0 }, () => ({
        code: "store_rejected",
        status: "rejected",
      })),
      ...Array.from({ length: counts.short ?? 0 }, () => ({ code: "store_short", status: "rejected" })),
      ...Array.from({ length: counts.fine ?? 0 }, () => ({ code: null, status: "accepted" })),
    ];

    for (const row of rows) {
      const [order] = await db
        .insert(parentOrders)
        .values({
          orderNumber: `HIST-${storeId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          customerId: someCustomer.id,
          deliveryZoneId: zone.id,
          deliveryAreaId: area.id,
          addressSnapshot: {
            areaId: area.id,
            areaNameAr: area.nameAr,
            zoneId: zone.id,
            zoneNameAr: zone.nameAr,
            label: "البيت",
            street: "شارع الجيش",
            lat: 31.189,
            lng: 31.301,
          },
          status: PARENT_ORDER_STATUSES.CANCELLED,
          stopsCount: 1,
          originalSubtotalPiasters: 1000,
          subtotalPiasters: 0,
          baseDeliveryFeePiasters: 1500,
          extraStopsFeePiasters: 0,
          totalCustomerDuePiasters: 0,
          totalDriverPayStoresPiasters: 0,
          totalPlatformCommissionPiasters: 0,
        })
        .returning();

      await db.insert(orderStops).values({
        parentOrderId: order.id,
        storeId,
        stopCode: `HIST-${order.id}`,
        sequenceOrder: 1,
        status: row.status,
        originalSubtotalPiasters: 1000,
        subtotalPiasters: row.status === "accepted" ? 1000 : 0,
        commissionPiasters: 0,
        driverPayStorePiasters: 0,
        slaDeadlineAt: createdAt,
        cancelReasonCode: row.code,
        createdAt,
      });
    }
  };

  await t.test("two refusals out of ten are not a pattern", async () => {
    await seedHistory(badStoreId, { lost: 2, fine: 8 });
    const pass = await processStoreReliability();
    assert.equal(
      pass.notified.some((row) => row.storeId === badStoreId),
      false,
    );
  });

  await t.test("four out of twelve is, and the admin hears it once", async () => {
    await seedHistory(badStoreId, { lost: 2 });
    const pass = await processStoreReliability();
    const mine = pass.notified.find((row) => row.storeId === badStoreId);
    assert.ok(mine, "the store is bad enough to report");
    assert.equal(mine.lostStops, 4);
    assert.equal(mine.receivedStops, 12);
    assert.equal(mine.lostRatioPercent, 33.3);

    const again = await processStoreReliability();
    assert.equal(
      again.notified.some((row) => row.storeId === badStoreId),
      false,
      "the same store is not reported again the next day",
    );
  });

  await t.test("the week passes and the same store can be reported again", async () => {
    await db
      .update(stores)
      .set({
        reliabilityNotifiedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      })
      .where(eq(stores.id, badStoreId));
    const pass = await processStoreReliability();
    assert.ok(pass.notified.some((row) => row.storeId === badStoreId));
  });

  await t.test("three losses out of thirty is a big store having a bad day", async () => {
    await seedHistory(busyStoreId, { lost: 3, fine: 27 });
    const pass = await processStoreReliability();
    assert.equal(
      pass.notified.some((row) => row.storeId === busyStoreId),
      false,
      "three in thirty is ten percent, under the line",
    );
  });

  await t.test("a store that accepts and then comes up short is counted, but not against it", async () => {
    await seedHistory(shortStoreId, { short: 5, fine: 5 });
    const pass = await processStoreReliability();
    assert.equal(
      pass.notified.some((row) => row.storeId === shortStoreId),
      false,
    );

    const list = await request(app)
      .get("/api/v1/admin/stores/reliability?days=7")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.stores.find(
      (store: { storeId: number }) => store.storeId === shortStoreId,
    );
    assert.ok(row);
    assert.equal(row.shortStops, 5);
    assert.equal(row.lostStops, 0);
    assert.equal(row.lostRatioPercent, 0);
    assert.equal(row.flagged, false);
  });

  await t.test("the admin list is worst first and shows the numbers behind the notice", async () => {
    const list = await request(app)
      .get("/api/v1/admin/stores/reliability?days=7&limit=50")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.days, 7);
    assert.equal(list.body.minLostStops, 3);
    assert.equal(list.body.minRatioPercent, 15);

    const mine = list.body.stores.find(
      (store: { storeId: number }) => store.storeId === badStoreId,
    );
    assert.ok(mine);
    assert.equal(mine.lostStops, 4);
    assert.equal(mine.receivedStops, 12);
    assert.equal(mine.flagged, true);

    const ratios = list.body.stores.map((store: { lostRatioPercent: number }) => store.lostRatioPercent);
    assert.deepEqual(ratios, [...ratios].sort((a: number, b: number) => b - a));

    const customerToken = await loginCustomer(phone("015", 9), "عميل الاعتمادية");
    const denied = await request(app)
      .get("/api/v1/admin/stores/reliability")
      .set("Authorization", `Bearer ${customerToken.accessToken}`);
    assert.equal(denied.status, 403);
  });
});

test("COD Failure Debt Lifecycle, Return OTP Commission Reversal & 2nd-Strike Auto-Ban + Instant Token Revocation", async () => {
  const customerPhone = `012${String(Date.now() + 3).slice(-8)}`;
  const cust = await loginCustomer(customerPhone, "عميل مرتجع");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  const addressId = addrRes.body.address.id;

  // Helper to place a quick bakery order and bring it to out_for_delivery
  async function dispatchBakeryOrderToDoor() {
    await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: bakeryVariantId, quantity: 1 });

    const co = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    const orderId = co.body.order.id as number;
    const stopId = co.body.stops[0].id as number;

    await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    const arr = await request(app)
      .post(`/api/v1/driver/stops/${stopId}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.189, lng: 31.301 });
    await request(app)
      .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arr.body.pickupCode });

    return { orderId, stopId, order: co.body.order };
  }

  // 1st failure: customer_refused and did not pay delivery -> 15 EGP (1500 piasters) debt added + Return OTP
  const first = await dispatchBakeryOrderToDoor();
  const fail1 = await request(app)
    .post(`/api/v1/driver/orders/${first.orderId}/fail-delivery`)
    .set("Authorization", `Bearer ${driver1Token}`)
    .send({ reason: "customer_refused", deliveryFeePaidByCustomer: false });
  assert.equal(fail1.status, 200);
  assert.equal(fail1.body.customerAutoBanned, false);
  assert.equal(fail1.body.addedDebtPiasters, 1500);

  // Store verifies Return OTP -> refunds store cash payout (no commission reversal) & sets parent returned
  const retCode = fail1.body.returnOtps[0].returnCode as string;
  const verifyReturn = await request(app)
    .post(`/api/v1/store/stops/${first.stopId}/verify-return`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: retCode });
  assert.equal(verifyReturn.status, 200);
  assert.equal(verifyReturn.body.updatedParent.status, "returned");

  const firstStopLedger = await db
    .select()
    .from(financialLedger)
    .where(eq(financialLedger.orderStopId, first.stopId));
  assert.equal(
    firstStopLedger.filter((l) => l.entryType === LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN).length,
    0,
  );
  const storeRefundRow = firstStopLedger.find(
    (l) => l.entryType === LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED,
  );
  assert.ok(storeRefundRow);
  assert.equal(storeRefundRow.amountPiasters, -1350);

  // Next order attaches 1500 piasters debt automatically, and concurrent checkout won't double-book it
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  const cartWithDebt = await request(app)
    .get("/api/v1/cart")
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(cartWithDebt.body.cart.appliedDebtPiasters, 1500);
  await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);

  const second = await dispatchBakeryOrderToDoor();
  assert.equal(second.order.appliedDebtPiasters, 1500);
  // Total = 1500 product + 1500 delivery + 1500 debt = 4500 piasters
  assert.equal(second.order.totalCustomerDuePiasters, 4500);

  // Deliver 2nd order -> clears unpaidDebtPiasters back to 0
  await request(app)
    .post(`/api/v1/driver/orders/${second.orderId}/deliver`)
    .set("Authorization", `Bearer ${driver1Token}`);

  const [custAfterSettle] = await db.select().from(users).where(eq(users.id, cust.user.id));
  assert.equal(custAfterSettle.unpaidDebtPiasters, 0);

  // 2nd COD failure triggers Auto-Ban + instant Access & Refresh token revocation!
  const third = await dispatchBakeryOrderToDoor();
  const fail2 = await request(app)
    .post(`/api/v1/driver/orders/${third.orderId}/fail-delivery`)
    .set("Authorization", `Bearer ${driver1Token}`)
    .send({ reason: "customer_no_answer", deliveryFeePaidByCustomer: true });
  assert.equal(fail2.status, 200);
  assert.equal(fail2.body.customerAutoBanned, true);

  // Existing Access Token is rejected immediately
  const blockedReq = await request(app)
    .get("/api/v1/orders")
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(blockedReq.status, 403);
  assert.equal(blockedReq.body.error.code, "ACCOUNT_BANNED");

  // Refresh Token is also revoked
  const blockedRefresh = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: cust.refreshToken });
  assert.equal(blockedRefresh.status, 401);
  assert.equal(blockedRefresh.body.error.code, "REFRESH_REVOKED");

  // Admin unbans customer and resets failedCodCount
  const unbanRes = await request(app)
    .patch(`/api/v1/admin/customers/${cust.user.id}/ban`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ isBanned: false, resetFailedCodCount: true });
  assert.equal(unbanRes.status, 200);
  assert.equal(unbanRes.body.customer.isBanned, false);
});

test("Audit coverage: store staff, device tokens, allowMultiStop, promote-to-master, concurrent stop failures & empty stop /continue", async () => {
  const mkPhone = (p: string) => `${p}${String(Date.now()).slice(-6)}`.slice(0, 11);

  // 1. Store owner registers multiple device tokens & creates cashier staff account
  const dev1 = await request(app)
    .post("/api/v1/auth/device-tokens")
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ token: "fcm-tablet-token-001", platform: "android" });
  const dev2 = await request(app)
    .post("/api/v1/auth/device-tokens")
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ token: "fcm-phone-token-002", platform: "ios" });
  assert.equal(dev1.status, 200);
  assert.equal(dev2.status, 200);

  const staffRes = await request(app)
    .post("/api/v1/store/staff")
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ name: "كاشير الأمل", phone: mkPhone("01088"), password: "Password@123" });
  assert.equal(staffRes.status, 201);

  const listStaff = await request(app)
    .get("/api/v1/store/staff")
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  assert.equal(listStaff.status, 200);
  assert.ok(listStaff.body.staff.length >= 2);

  // 2. Promote custom product to Master Catalog
  const bProds = await request(app)
    .get("/api/v1/store/products")
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  const customProd = bProds.body.products.find((p: { masterProductId: number | null }) => p.masterProductId === null);
  assert.ok(customProd);
  const promoteRes = await request(app)
    .post(`/api/v1/admin/products/${customProd.id}/promote-to-master`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({});
  assert.equal(promoteRes.status, 201);
  assert.ok(promoteRes.body.masterProduct.id);

  // 3. allowMultiStop = false blocks combining with another store in cart
  const singleCat = await request(app)
    .post("/api/v1/admin/categories")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      slug: `restaurants-${Date.now()}`,
      nameAr: "مطاعم",
      nameEn: "Restaurants",
      defaultCommissionBps: 1000,
      allowMultiStop: false,
    });
  assert.equal(singleCat.status, 201);

  const restStore = await request(app)
    .post("/api/v1/admin/stores")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      categoryId: singleCat.body.category.id,
      name: "مطعم المدينة",
      phone: mkPhone("01077"),
      addressText: "نبروه",
      lat: 31.19,
      lng: 31.302,
      ownerName: "صاحب المطعم",
      ownerPhone: mkPhone("01076"),
      ownerPassword: "Password@123",
    });
  const restToken = await loginStaff(restStore.body.ownerUser.phone, "Password@123");
  const restProd = await request(app)
    .post("/api/v1/store/products")
    .set("Authorization", `Bearer ${restToken}`)
    .send({
      name: "وجبة كشري",
      unitType: "piece",
      variants: [{ label: "كبير", unitType: "piece", pricePiasters: 5000 }],
    });
  const restVariantId = restProd.body.variants[0].id;

  const cust = await loginCustomer(mkPhone("01299"), "عميل تست");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  const addressId = addrRes.body.address.id;

  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  const multiStopBlocked = await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: restVariantId, quantity: 1 });
  assert.equal(multiStopBlocked.status, 400);
  assert.equal(multiStopBlocked.body.error.code, "MULTI_STOP_NOT_ALLOWED");
  await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);

  // 4. Two stores fail on the same order. The order keeps the part that survived, never freezes on the
  // customer, and only loses a stop's fee when a stop really leaves.
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: milkVariantId, quantity: 1 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: pepper10VariantId, quantity: 1 });

  const co = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId });
  assert.equal(co.status, 201);
  const orderId = co.body.order.id as number;
  const stops = co.body.stops as Array<{ id: number; storeId: number }>;
  const bStop = stops.find((s) => s.storeId === bakeryStoreId)!;
  const smStop = stops.find((s) => s.storeId === supermarketStoreId)!;
  const attStop = stops.find((s) => s.storeId === attaraStoreId)!;

  // The bakery's only item is unavailable, which is the whole stop: it counts as a rejection, and no
  // other bakery carries that item at the same price, so the part comes off the order.
  const bBoard = await request(app)
    .get("/api/v1/store/stops")
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  const bItem = bBoard.body.stops.find((s: { id: number }) => s.id === bStop.id).items[0];
  const r1 = await request(app)
    .post(`/api/v1/store/stops/${bStop.id}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ unavailableItems: [{ orderItemId: bItem.id }] });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.rejected, true);
  await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, bakeryStoreId));

  // The attara refuses its stop at the same time. Nothing asks the customer anything.
  const r2 = await request(app)
    .post(`/api/v1/store/stops/${attStop.id}/reject`)
    .set("Authorization", `Bearer ${attaraStaffToken}`)
    .send({ reason: "مغلق للصيانة" });
  assert.equal(r2.status, 200);
  // Two stores are gone and the order is still moving: it never freezes on the customer, and a
  // replacement store may have taken either part over.
  assert.equal(r2.body.order.status, "awaiting_stores");
  assert.ok(r2.body.order.stopsCount >= 1);
  assert.equal(r2.body.order.extraStopsFeePiasters, (r2.body.order.stopsCount - 1) * 1000);

  // The surviving stop accepts. The order is ready for a driver unless a replacement store took one
  // of the failed parts over, in which case it waits on that store and on nothing else.
  const smAcc = await request(app)
    .post(`/api/v1/store/stops/${smStop.id}/accept`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({});
  assert.equal(smAcc.status, 200, JSON.stringify(smAcc.body));
  assert.ok(["ready_for_driver", "awaiting_stores"].includes(smAcc.body.order.status));
  const afterDetail = await request(app)
    .get(`/api/v1/orders/${orderId}`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(
    afterDetail.body.stops.find((row: { id: number }) => row.id === smStop.id).status,
    "accepted",
  );
});

test("Commission claims: whole balance per claim, admin accept or reject, Cairo week and stale guard", async (t) => {
  await db.execute(
    sql`TRUNCATE TABLE shipping_company_commission_claims, financial_ledger RESTART IDENTITY`,
  );

  const base = String(Date.now()).slice(-7);
  const suffix = (n: number) => `${base}${n}`;
  const companyPassword = "Company@123456";
  const phoneA = `015${suffix(1)}`;
  const phoneB = `012${suffix(2)}`;
  const phoneC = `010${suffix(3)}`;

  const makeCompany = async (label: string, phone: string) => {
    const created = await request(app)
      .post("/api/v1/admin/shipping-companies")      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: label, companyName: label, phone, password: companyPassword });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.company.id as number;
  };

  const companyAId = await makeCompany("Claims Logistics", phoneA);
  const companyBId = await makeCompany("Claims Delta", phoneB);
  const companyCId = await makeCompany("Claims Empty", phoneC);
  const tokenA = await loginStaff(phoneA, companyPassword);
  const tokenB = await loginStaff(phoneB, companyPassword);
  const tokenC = await loginStaff(phoneC, companyPassword);

  const insertRow = async (
    companyId: number | null,
    amountPiasters: number,
    entryType: string,
    createdAt: string,
  ) => {
    const [row] = await db
      .insert(financialLedger)
      .values({
        shippingCompanyId: companyId,
        accountScope: "platform",
        entryType,
        amountPiasters,
        note: "claims fixture",
        createdAt: new Date(createdAt),
      })
      .returning();
    return row;
  };

  await insertRow(companyAId, 1000, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED, "2026-03-02T12:00:00+02:00");
  await insertRow(companyAId, 500, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED, "2026-03-10T12:00:00+02:00");
  await insertRow(
    companyAId,
    -200,
    LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
    "2026-03-10T13:00:00+02:00",
  );
  await insertRow(companyBId, 700, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED, "2026-03-03T09:00:00+02:00");
  // The delivery fee is the company's revenue and never enters a claim.
  const feeRow = await insertRow(
    companyAId,
    1500,
    LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED,
    "2026-03-02T12:00:00+02:00",
  );
  // Commission with no company behind it can never be claimed; the overview names it separately.
  await insertRow(null, 400, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED, "2026-03-04T09:00:00+02:00");

  await t.test("a company with nothing outstanding cannot claim", async () => {
    const res = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenC}`);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "NO_OUTSTANDING_COMMISSION");
  });

  await t.test("the summary reports the balance by Cairo week and leaves the fee out", async () => {
    const res = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(res.status, 200);
    const commission = res.body.commission;
    assert.equal(commission.outstandingPiasters, 1300);
    assert.equal(commission.entryCount, 3);
    assert.equal(commission.byWeek.length, 2);
    assert.equal(commission.byWeek[0].amountPiasters, 1000);
    assert.equal(commission.byWeek[1].amountPiasters, 300);
    // Monday 2 March 2026 00:00 Cairo is Sunday 1 March 2026 22:00 UTC.
    assert.equal(
      new Date(commission.oldestOpenWeek.periodStart).toISOString(),
      "2026-03-01T22:00:00.000Z",
    );
    assert.equal(commission.canClaim, true);

    const other = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(other.body.commission.outstandingPiasters, 700);
  });

  let claimAId = 0;
  await t.test("a claim takes the whole balance, and a second one waits its turn", async () => {
    const res = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ referenceNote: "bank transfer 4412" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const claim = res.body.claim;
    claimAId = claim.id as number;
    assert.equal(claim.amountPiasters, 1300);
    assert.equal(claim.entryCount, 3);
    assert.equal(claim.status, "pending");
    assert.equal(claim.referenceNote, "bank transfer 4412");
    assert.equal(new Date(claim.periodStart).toISOString(), "2026-03-01T22:00:00.000Z");

    const second = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, "CLAIM_ALREADY_PENDING");

    const summary = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(summary.body.commission.canClaim, false);
    assert.equal(summary.body.commission.pendingClaim.id, claimAId);
  });

  await t.test("the admin sees the claim with the rows it covers", async () => {
    const list = await request(app)
      .get("/api/v1/admin/commission/claims?status=pending")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(list.status, 200);
    const mine = list.body.claims.find((row: { id: number }) => row.id === claimAId);
    assert.ok(mine);
    assert.equal(mine.companyName, "Claims Logistics");

    const detail = await request(app)
      .get(`/api/v1/admin/commission/claims/${claimAId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.entries.length, 3);
    assert.equal(
      detail.body.entries.reduce(
        (sum: number, row: { amountPiasters: number }) => sum + row.amountPiasters,
        0,
      ),
      1300,
    );
    assert.equal(
      detail.body.entries.some((row: { id: number }) => row.id === feeRow.id),
      false,
    );
  });

  await t.test("accepting settles exactly the covered rows", async () => {
    const res = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claimAId}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.claim.status, "accepted");

    const settled = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.commissionClaimId, claimAId));
    assert.equal(settled.length, 3);
    assert.equal(
      settled.reduce((sum, row) => sum + row.amountPiasters, 0),
      1300,
    );

    const [feeAfter] = await db.select().from(financialLedger).where(eq(financialLedger.id, feeRow.id));
    assert.equal(feeAfter.commissionClaimId, null);

    const summary = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(summary.body.commission.outstandingPiasters, 0);
    assert.equal(summary.body.commission.canClaim, false);

    const again = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claimAId}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "CLAIM_NOT_PENDING");

    const other = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(other.body.commission.outstandingPiasters, 700);
  });

  await t.test("a rejection needs a reason, keeps the balance, and allows a resubmission", async () => {
    const claim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(claim.status, 201);
    const claimId = claim.body.claim.id as number;

    const noReason = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claimId}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    assert.equal(noReason.status, 400);

    const rejected = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claimId}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "التحويل لم يصل" });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.claim.status, "rejected");
    assert.equal(rejected.body.claim.rejectionReason, "التحويل لم يصل");

    const stillOwed = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(stillOwed.body.commission.outstandingPiasters, 700);
    assert.equal(stillOwed.body.commission.canClaim, true);
    assert.equal(stillOwed.body.commission.recentClaims[0].status, "rejected");

    const resubmitted = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(resubmitted.status, 201);

    // A row that lands after the claim was submitted has a higher id than the watermark, so it waits
    // for the next claim instead of riding along with this one.
    await insertRow(companyBId, 100, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED, "2026-03-11T09:00:00+02:00");
    const accepted = await request(app)
      .patch(`/api/v1/admin/commission/claims/${resubmitted.body.claim.id}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.claim.amountPiasters, 700);

    const remaining = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(remaining.body.commission.outstandingPiasters, 100);
  });

  await t.test("a claim whose covered rows changed is refused as stale", async () => {
    const coveredRow = await insertRow(
      companyCId,
      300,
      LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
      "2026-03-12T09:00:00+02:00",
    );
    const claim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenC}`);
    assert.equal(claim.status, 201);
    assert.equal(claim.body.claim.amountPiasters, 300);

    // Something rewrote a covered row after the claim was submitted: the figure nobody verified.
    await db
      .update(financialLedger)
      .set({ amountPiasters: 250 })
      .where(eq(financialLedger.id, coveredRow.id));

    const stale = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claim.body.claim.id}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "CLAIM_STALE");
    assert.equal(stale.body.error.details.claimedAmountPiasters, 300);
    assert.equal(stale.body.error.details.currentAmountPiasters, 250);

    // Nothing settled: the row still carries no claim.
    const [after] = await db.select().from(financialLedger).where(eq(financialLedger.id, coveredRow.id));
    assert.equal(after.commissionClaimId, null);
  });

  await t.test("the admin overview reports outstanding, age, pending claims and accepted totals", async () => {
    const march = await request(app)
      .get("/api/v1/admin/commission/overview?from=2026-03-01&to=2026-03-31")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(march.status, 200);
    const rows = march.body.overview.companies;
    const a = rows.find((row: { companyId: number }) => row.companyId === companyAId);
    const b = rows.find((row: { companyId: number }) => row.companyId === companyBId);
    const c = rows.find((row: { companyId: number }) => row.companyId === companyCId);
    assert.ok(a && b && c);
    assert.equal(a.outstandingPiasters, 0);
    assert.equal(b.outstandingPiasters, 100);
    assert.equal(b.pendingClaimPiasters, 0);
    assert.equal(c.outstandingPiasters, 250);
    assert.equal(c.pendingClaimPiasters, 300);
    assert.equal(typeof b.oldestOpenWeekAgeWeeks, "number");
    assert.equal(march.body.overview.totals.unattributedOutstandingPiasters, 400);

    const december = await request(app)
      .get("/api/v1/admin/commission/overview?from=2026-12-01&to=2027-01-01")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(december.status, 200);
    const acceptedA = december.body.overview.companies.find(
      (row: { companyId: number }) => row.companyId === companyAId,
    );
    assert.equal(acceptedA.acceptedInRangePiasters, 1300);
    assert.equal(acceptedA.acceptedInRangeCount, 1);
  });

  await t.test("a company cannot add the same driver phone twice", async () => {
    const dupPhone = `0109${suffix(9)}`.slice(0, 11);
    const first = await request(app)
      .post("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "سائق أول", phone: dupPhone });
    assert.equal(first.status, 201);
    const second = await request(app)
      .post("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "سائق مكرر", phone: dupPhone });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, "PHONE_TAKEN");
  });
});

test("Return ledger integrity, returns endpoints & backfill script", async (t) => {
  await db.execute(
    sql`TRUNCATE TABLE shipping_company_commission_claims, financial_ledger RESTART IDENTITY`,
  );

  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`011${suffix}12`.slice(0, 11), "عميل المرتجعات");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201);
  const addressId = addrRes.body.address.id as number;

  // Raise auto-ban threshold so this customer can execute multiple failed-COD scenarios cleanly
  await request(app)
    .patch("/api/v1/admin/settings")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ autoBanFailedCodThreshold: 10 });

  async function dispatchOrderToDoor() {
    await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);
    const addRes = await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    assert.equal(addRes.status, 200);

    const co = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    const orderId = co.body.order.id as number;
    const stopId = co.body.stops[0].id as number;

    await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    const arr = await request(app)
      .post(`/api/v1/driver/stops/${stopId}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.189, lng: 31.301 });
    await request(app)
      .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arr.body.pickupCode });

    return { orderId, stopId };
  }

  // Case 1 & 2 & 5 & 7: unpaid failed delivery -> return OTP verified
  const unpaid = await dispatchOrderToDoor();
  await db
    .update(financialLedger)
    .set({ createdAt: new Date("2026-02-02T12:00:00+02:00") })
    .where(eq(financialLedger.parentOrderId, unpaid.orderId));

  const failUnpaid = await request(app)
    .post(`/api/v1/driver/orders/${unpaid.orderId}/fail-delivery`)
    .set("Authorization", `Bearer ${driver1Token}`)
    .send({
      reason: "customer_refused",
      deliveryFeePaidByCustomer: false,
      note: "العميل رفض استلام الكيس",
    });
  assert.equal(failUnpaid.status, 200);
  const unpaidReturnCode = failUnpaid.body.returnOtps[0].returnCode as string;

  // Put debt entry in W1 so W1 stays cleanly ordered
  await db
    .update(financialLedger)
    .set({ createdAt: new Date("2026-02-02T13:00:00+02:00") })
    .where(
      and(
        eq(financialLedger.parentOrderId, unpaid.orderId),
        eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_ADDED),
      ),
    );

  // Stop has cancelReason = input.reason (not free-text note) and appears as returning
  const [returningStop] = await db.select().from(orderStops).where(eq(orderStops.id, unpaid.stopId));
  assert.equal(returningStop.cancelReason, "customer_refused");

  const returningList = await request(app)
    .get(`/api/v1/admin/returns?storeId=${bakeryStoreId}&status=returning&reason=customer_refused`)
    .set("Authorization", `Bearer ${adminToken}`);
  assert.equal(returningList.status, 200);
  assert.ok(returningList.body.returns.some((r: { stopId: number }) => r.stopId === unpaid.stopId));

  const verifyUnpaid = await request(app)
    .post(`/api/v1/store/stops/${unpaid.stopId}/verify-return`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: unpaidReturnCode });
  assert.equal(verifyUnpaid.status, 200);
  assert.equal(verifyUnpaid.body.updatedParent.status, "returned");

  // Push returned ledger row into W2 to test cross-week boundary invariance (#4)
  await db
    .update(financialLedger)
    .set({ createdAt: new Date("2026-02-10T10:00:00+02:00") })
    .where(
      and(
        eq(financialLedger.orderStopId, unpaid.stopId),
        eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED),
      ),
    );

  await t.test("1. Returned order has zero commission_accrued and zero commission_reversed_return + history row", async () => {
    const rows = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, unpaid.orderId));
    assert.equal(rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED).length, 0);
    assert.equal(
      rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN).length,
      0,
    );

    const history = await db
      .select()
      .from(orderStatusHistory)
      .where(
        and(
          eq(orderStatusHistory.parentOrderId, unpaid.orderId),
          eq(orderStatusHistory.orderStopId, unpaid.stopId),
          eq(orderStatusHistory.fromStatus, "returning"),
          eq(orderStatusHistory.toStatus, "returned"),
        ),
      );
    assert.equal(history.length, 1);
  });

  await t.test("2. verify-return writes exactly one STORE_PAYOUT_REVERSED with negative payout and no claim", async () => {
    const reversals = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, unpaid.stopId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED),
        ),
      );
    assert.equal(reversals.length, 1);
    assert.equal(reversals[0].amountPiasters, -(await stopRowById(unpaid.stopId)).driverPayStorePiasters);
    assert.equal(reversals[0].accountScope, "store");
    assert.equal(reversals[0].commissionClaimId, null);
  });

  await t.test("3 & 4. A return before delivery leaves no commission behind, so there is nothing to claim", async () => {
    const rows = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, unpaid.orderId));
    assert.equal(
      rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED).length,
      0,
    );
    assert.equal(
      rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN).length,
      0,
    );
    assert.equal(rows.every((r) => r.commissionClaimId === null), true);
  });

  await t.test("5. Net cash balance for returned stop (store_payout_cash + store_payout_reversed) equals zero", async () => {
    const stopCashRows = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, unpaid.stopId),
          inArray(financialLedger.entryType, [
            LEDGER_ENTRY_TYPES.STORE_PAYOUT_CASH,
            LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED,
          ]),
        ),
      );
    const net = stopCashRows.reduce((sum, r) => sum + r.amountPiasters, 0);
    assert.equal(stopCashRows.length, 2);
    assert.equal(net, 0);
  });

  await t.test("7. Calling verify-return twice returns 400 and does not write a duplicate row", async () => {
    const secondVerify = await request(app)
      .post(`/api/v1/store/stops/${unpaid.stopId}/verify-return`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: unpaidReturnCode });
    assert.equal(secondVerify.status, 400);

    const reversals = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.orderStopId, unpaid.stopId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED),
        ),
      );
    assert.equal(reversals.length, 1);
  });

  await t.test("6. Paid failed delivery settles delivery_fee_accrued with zero orders; unpaid customer_debt_added stays unsettled", async () => {
    const paidFail = await dispatchOrderToDoor();
    const failPaid = await request(app)
      .post(`/api/v1/driver/orders/${paidFail.orderId}/fail-delivery`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ reason: "customer_no_answer", deliveryFeePaidByCustomer: true });
    assert.equal(failPaid.status, 200);
    await request(app)
      .post(`/api/v1/store/stops/${paidFail.stopId}/verify-return`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: failPaid.body.returnOtps[0].returnCode });

    await db
      .update(financialLedger)
      .set({ createdAt: new Date("2026-02-10T15:00:00+02:00") })
      .where(eq(financialLedger.parentOrderId, paidFail.orderId));

    const [feeRow] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, paidFail.orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED),
        ),
      );
    assert.ok(feeRow);
    assert.equal(feeRow.amountPiasters, 1500);

    // The fee is the shipping company's revenue, so it never enters a claim.
    await settleAllOutstandingCommission();
    assert.equal(feeRow.commissionClaimId, null);

    const [debtAddedRow] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, unpaid.orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_ADDED),
        ),
      );
    assert.ok(debtAddedRow);
    assert.equal(debtAddedRow.commissionClaimId, null);
  });

  await t.test("9. Normal delivered order still emits one commission_accrued and one customer_collect_cash and counts once", async () => {
    const normal = await dispatchOrderToDoor();
    const del = await request(app)
      .post(`/api/v1/driver/orders/${normal.orderId}/deliver`)
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(del.status, 200);

    const rows = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, normal.orderId));
    assert.equal(rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED).length, 1);
    assert.equal(rows.filter((r) => r.entryType === LEDGER_ENTRY_TYPES.CUSTOMER_COLLECT_CASH).length, 1);

    await db
      .update(financialLedger)
      .set({ createdAt: new Date("2026-02-16T12:00:00+02:00") })
      .where(eq(financialLedger.parentOrderId, normal.orderId));

    await settleAllOutstandingCommission();
    const [commissionRow] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, normal.orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED),
        ),
      );
    assert.ok(commissionRow);
    assert.ok(commissionRow.commissionClaimId !== null);
  });

  await t.test("Admin/Store returns endpoints filter accurately and /store/stats keeps numeric returnedStops", async () => {
    const adminReturns = await request(app)
      .get(`/api/v1/admin/returns?storeId=${bakeryStoreId}&reason=customer_refused&status=returned`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(adminReturns.status, 200);
    assert.ok(adminReturns.body.returns.length >= 1);
    const item = adminReturns.body.returns.find((r: { stopId: number }) => r.stopId === unpaid.stopId);
    assert.ok(item);
    assert.equal(item.reason, "customer_refused");
    assert.equal(item.status, "returned");
    assert.equal(item.returnedAmountPiasters, (await stopRowById(unpaid.stopId)).driverPayStorePiasters);
    assert.ok(item.returnedAt);
    assert.equal(item.store.id, bakeryStoreId);
    assert.ok(item.driver?.id);
    assert.equal("refundAmountPiasters" in item, false);

    const storeReturns = await request(app)
      .get("/api/v1/store/returns?status=returned")
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(storeReturns.status, 200);
    assert.ok(storeReturns.body.returns.every((r: { store: { id: number } }) => r.store.id === bakeryStoreId));

    const stats = await request(app)
      .get("/api/v1/store/stats")
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(stats.status, 200);
    assert.equal(typeof stats.body.stats.returnedStops, "number");
    assert.ok(stats.body.stats.returnedStops >= 2);
  });

  await t.test("10. Goods returned after delivery take the platform commission with them", async () => {
    const late = await dispatchOrderToDoor();
    const deliveredLate = await request(app)
      .post(`/api/v1/driver/orders/${late.orderId}/deliver`)
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(deliveredLate.status, 200);

    const [commission] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, late.orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED),
        ),
      );
    assert.ok(commission);
    assert.ok(commission.amountPiasters > 0);

    // The goods come back after the order was delivered: the store takes them in with a return OTP.
    await db
      .update(orderStops)
      .set({ status: STOP_STATUSES.RETURNING })
      .where(eq(orderStops.id, late.stopId));
    await db.insert(orderOtps).values({
      orderStopId: late.stopId,
      driverId: commission.driverId as number,
      otpType: "return",
      codeHash: hashOtp("4321", `${late.stopId}:return`),
      codeEncrypted: "test",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const verified = await request(app)
      .post(`/api/v1/store/stops/${late.stopId}/verify-return`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: "4321" });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));

    const rows = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, late.orderId));
    const reversal = rows.find(
      (row) => row.entryType === LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
    );
    assert.ok(reversal);
    assert.equal(reversal.amountPiasters, -commission.amountPiasters);
    assert.equal(reversal.shippingCompanyId, commission.shippingCompanyId);
    assert.equal(reversal.accountScope, "platform");

    // The order carries no commission at all now.
    const netCommission = rows
      .filter(
        (row) =>
          row.entryType === LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED ||
          row.entryType === LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
      )
      .reduce((sum, row) => sum + row.amountPiasters, 0);
    assert.equal(netCommission, 0);
  });

  await t.test("8. Backfill script refuses once a claim exists, dry-runs IDs, converts idempotently on empty DB", async () => {
    // A single claim is enough: from then on commission_reversed_return rows are written by the
    // return flow itself and the legacy backfill must not touch them.
    await db.insert(shippingCompanyCommissionClaims).values({
      shippingCompanyId: fixtureCompanyId,
      periodStart: new Date("2026-02-08T22:00:00.000Z"),
      periodEnd: new Date("2026-02-15T22:00:00.000Z"),
      claimedAmountPiasters: 0,
      entryCount: 0,
      ledgerWatermarkId: 0,
      status: "rejected",
      submittedBy: fixtureCompanyId,
      rejectionReason: "blocker fixture",
    });
    await assert.rejects(
      () => backfillLegacyReturnLedger({ apply: true }),
      /shipping_company_commission_claims/,
    );

    // Reset the claims and the ledger, then insert a synthetic legacy commission_reversed_return row
    await db.execute(
      sql`TRUNCATE TABLE shipping_company_commission_claims, financial_ledger RESTART IDENTITY`,
    );
    const legacyCreatedAt = new Date("2026-02-03T09:15:00.000Z");
    const [legacyRow] = await db
      .insert(financialLedger)
      .values({
        parentOrderId: unpaid.orderId,
        orderStopId: unpaid.stopId,
        storeId: bakeryStoreId,
        driverId: null,
        accountScope: "platform",
        entryType: LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
        amountPiasters: -150,
        note: "Synthetic legacy row",
        createdAt: legacyCreatedAt,
      })
      .returning();

    const dryRun = await backfillLegacyReturnLedger({ apply: false });
    assert.equal(dryRun.mode, "dry_run");
    assert.deepEqual(dryRun.legacyRowIds, [legacyRow.id]);
    assert.equal(dryRun.insertedIds.length, 0);
    assert.equal(dryRun.deletedIds.length, 0);

    const apply1 = await backfillLegacyReturnLedger({ apply: true });
    assert.equal(apply1.mode, "apply");
    assert.deepEqual(apply1.legacyRowIds, [legacyRow.id]);
    assert.equal(apply1.insertedIds.length, 1);
    assert.deepEqual(apply1.deletedIds, [legacyRow.id]);

    const afterApply1 = await db.select().from(financialLedger);
    assert.equal(afterApply1.length, 1);
    assert.equal(afterApply1[0].entryType, LEDGER_ENTRY_TYPES.STORE_PAYOUT_REVERSED);
    assert.equal(afterApply1[0].amountPiasters, -(await stopRowById(unpaid.stopId)).driverPayStorePiasters);
    assert.equal(afterApply1[0].accountScope, "store");
    assert.equal(afterApply1[0].commissionClaimId, null);
    assert.equal(afterApply1[0].createdAt.toISOString(), legacyCreatedAt.toISOString());

    // Second run is a no-op (idempotent)
    const apply2 = await backfillLegacyReturnLedger({ apply: true });
    assert.deepEqual(apply2.legacyRowIds, []);
    assert.deepEqual(apply2.insertedIds, []);
    assert.deepEqual(apply2.deletedIds, []);

    const afterApply2 = await db.select().from(financialLedger);
    assert.equal(afterApply2.length, 1);
  });

  // Restore default threshold
  await request(app)
    .patch("/api/v1/admin/settings")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ autoBanFailedCodThreshold: 2 });
});

test("Shipping company: admin creation, driver ownership, assignment, collection and stats", async (t) => {
  const base = String(Date.now()).slice(-7);
  const suffix = (n: number) => `${base}${n}`;
  const phoneA = `015${suffix(1)}`;
  const phoneB = `012${suffix(2)}`;
  const companyPassword = "Company@123456";

  const createA = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Nabroh Logistics",
      companyName: "Nabroh Logistics",
      phone: phoneA,
      password: companyPassword,
    });
  assert.equal(createA.status, 201);
  assert.equal(createA.body.company.companyName, "Nabroh Logistics");
  const companyAId = createA.body.company.id as number;

  const createB = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Delta Shipping",
      companyName: "Delta Shipping",
      phone: phoneB,
      password: companyPassword,
    });
  assert.equal(createB.status, 201);
  const companyBId = createB.body.company.id as number;

  const tokenA = await loginStaff(phoneA, companyPassword);
  const tokenB = await loginStaff(phoneB, companyPassword);

  await t.test("admin creates companies; customer and driver tokens cannot reach the company API", async () => {
    const list = await request(app)
      .get("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(list.status, 200);
    const mine = list.body.companies.filter((c: { id: number }) => [companyAId, companyBId].includes(c.id));
    assert.equal(mine.length, 2);

    const customer = await loginCustomer(`011${suffix(4)}`, "عميل الشحن");
    const denied = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${customer.accessToken}`);
    assert.equal(denied.status, 403);

    const driverDenied = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(driverDenied.status, 403);

    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.company.companyName, "Nabroh Logistics");
    assert.equal(me.body.company.driversCount, 0);
  });

  const driverPhone = `010${suffix(3)}`;
  const createDriver = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "سائق الشركة", phone: driverPhone });
  assert.equal(createDriver.status, 201);
  const driverId = createDriver.body.driver.id as number;

  await t.test("a company only sees and edits its own drivers", async () => {
    const listA = await request(app)
      .get("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(listA.status, 200);
    assert.equal(listA.body.drivers.length, 1);
    assert.equal(listA.body.drivers[0].id, driverId);

    const listB = await request(app)
      .get("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(listB.body.drivers.length, 0);

    const patchB = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ isActive: false });
    assert.equal(patchB.status, 404);

    const dup = await request(app)
      .post("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ name: "سائق مكرر", phone: driverPhone, password: "Driver@123456" });
    assert.equal(dup.status, 409);

    // A new driver is off duty: he shows on the drivers page but is not offered to the picker.
    assert.equal(listA.body.drivers[0].isAvailable, false);
    assert.equal(listA.body.drivers[0].isAssignable, false);
    const picker = await request(app)
      .get("/api/v1/shipping-company/drivers?available=true")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(picker.status, 200);
    assert.equal(picker.body.drivers.length, 0);
  });

  // Build one ready order at the bakery
  const cust = await loginCustomer(`011${suffix(5)}`, "عميل التعيين");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ areaId: nabrohAreaId, label: "البيت", street: "نبروه", lat: 31.189, lng: 31.301, isDefault: true });
  const addressId = addrRes.body.address.id as number;

  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  const checkout = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId });
  assert.equal(checkout.status, 201);
  const orderId = checkout.body.order.id as number;
  const stopId = checkout.body.stops[0].id as number;

  await request(app)
    .post(`/api/v1/store/stops/${stopId}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`);

  await t.test("assignment is company-scoped and single-use", async () => {
    const available = await request(app)
      .get("/api/v1/shipping-company/orders/available?limit=100")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(available.status, 200);
    assert.ok(Array.isArray(available.body.orders));

    // Before a company takes the order the board shows the area, the amount and the stop count,
    // and nothing about the stores. The board is oldest first and shared with leftover orders from
    // earlier runs, so page until this order shows up.
    let onBoard = available.body.orders.find((o: { id: number }) => o.id === orderId);
    for (let offset = 100; !onBoard && offset <= 500; offset += 100) {
      const page = await request(app)
        .get(`/api/v1/shipping-company/orders/available?limit=100&offset=${offset}`)
        .set("Authorization", `Bearer ${tokenA}`);
      onBoard = page.body.orders.find((o: { id: number }) => o.id === orderId);
      if (page.body.orders.length < 100) {
        break;
      }
    }
    assert.ok(onBoard, "the order should be on the available board");
    assert.equal(onBoard.areaNameAr, "مدينة نبروه");
    assert.equal(onBoard.storesCount, 1);
    // What the company pays the stores, not what the customer pays.
    assert.equal(
      onBoard.storePayPiasters,
      (await orderRowById(orderId)).totalDriverPayStoresPiasters,
    );
    assert.ok(onBoard.storePayPiasters < checkout.body.order.totalCustomerDuePiasters);
    assert.equal(onBoard.stops, undefined);
    assert.equal(onBoard.deliveryFeePiasters, undefined);
    // Nothing about the shops: no names, addresses, phones or coordinates anywhere in the entry.
    assert.deepEqual(Object.keys(onBoard).sort(), [
      "areaNameAr",
      "createdAt",
      "id",
      "orderNumber",
      "storePayPiasters",
      "storesCount",
    ]);

    const wrongCompany = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ driverId });
    assert.equal(wrongCompany.status, 404);

    // Off duty: the company cannot hand him work until he is available.
    const unavailable = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ driverId });
    assert.equal(unavailable.status, 409);
    assert.equal(unavailable.body.error.code, "DRIVER_NOT_AVAILABLE");

    // Availability is the company's call.
    const onDuty = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ isAvailable: true });
    assert.equal(onDuty.status, 200, JSON.stringify(onDuty.body));

    const pickerNow = await request(app)
      .get("/api/v1/shipping-company/drivers?available=true")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(pickerNow.body.drivers.length, 1);
    assert.equal(pickerNow.body.drivers[0].id, driverId);
    assert.equal(pickerNow.body.drivers[0].isAssignable, true);

    const assigned = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ driverId });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.body.order.status, "driver_assigned");

    const detail = await request(app)
      .get(`/api/v1/shipping-company/orders/${orderId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.order.stops[0].stopId, stopId);
    assert.ok(detail.body.order.stops[0].storeLat);
    assert.ok(detail.body.order.stops[0].storePhone);
    assert.ok(detail.body.order.deliveryFeePiasters > 0);
    // Nothing picked up yet, so the dashboard may still offer reassignment.
    assert.equal(detail.body.order.hasPickedUpStops, false);
    assert.equal(detail.body.order.canReassign, true);

    const detailOther = await request(app)
      .get(`/api/v1/shipping-company/orders/${orderId}`)
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(detailOther.status, 404);

    const again = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ driverId });
    assert.equal(again.status, 409);

    const ordersA = await request(app)
      .get("/api/v1/shipping-company/orders")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(ordersA.body.orders.length, 1);
    const ordersB = await request(app)
      .get("/api/v1/shipping-company/orders")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(ordersB.body.orders.length, 0);
  });

  const driverToken = await loginStaff(driverPhone, driverPhone);
  const arrived = await request(app)
    .post(`/api/v1/driver/stops/${stopId}/arrive`)
    .set("Authorization", `Bearer ${driverToken}`)
    .send({ lat: 31.189, lng: 31.301 });
  assert.equal(arrived.status, 200);
  await request(app)
    .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: arrived.body.pickupCode });
  const delivered = await request(app)
    .post(`/api/v1/driver/orders/${orderId}/deliver`)
    .set("Authorization", `Bearer ${driverToken}`);
  assert.equal(delivered.status, 200);

  await t.test("the company records that it received the money, and it gates nothing", async () => {
    const notMine = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/confirm-collection`)
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(notMine.status, 404);

    const confirmed = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/confirm-collection`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(confirmed.status, 200);
    assert.ok(confirmed.body.order.collectionConfirmedAt);

    const twice = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/confirm-collection`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, "COLLECTION_ALREADY_CONFIRMED");

    // It is the company's own record: the company order list carries it.
    const orders = await request(app)
      .get("/api/v1/shipping-company/orders")
      .set("Authorization", `Bearer ${tokenA}`);
    const mine = orders.body.orders.find((row: { id: number }) => row.id === orderId);
    assert.ok(mine.collectionConfirmedAt);

    // The admin no longer approves a per-order collection: claims are the only thing he reviews.
    const adminRoute = await request(app)
      .patch(`/api/v1/admin/orders/${orderId}/approve-collection`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(adminRoute.status, 404);
  });

  await t.test("the company claims its commission and the admin settles it", async () => {
    // The commission is outstanding from delivery, confirmed or not.
    const summary = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(summary.status, 200);
    const owed = summary.body.commission.outstandingPiasters as number;
    assert.ok(owed > 0);
    assert.equal(summary.body.commission.canClaim, true);

    // The other company owes nothing and cannot claim anything.
    const nothingToClaim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(nothingToClaim.status, 400);
    assert.equal(nothingToClaim.body.error.code, "NO_OUTSTANDING_COMMISSION");

    const claim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ referenceNote: "instapay 998" });
    assert.equal(claim.status, 201, JSON.stringify(claim.body));
    assert.equal(claim.body.claim.amountPiasters, owed);

    const twice = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, "CLAIM_ALREADY_PENDING");

    const accepted = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claim.body.claim.id}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.claim.status, "accepted");

    const acceptedAgain = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claim.body.claim.id}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(acceptedAgain.status, 409);
    assert.equal(acceptedAgain.body.error.code, "CLAIM_NOT_PENDING");

    const after = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(after.body.commission.outstandingPiasters, 0);
  });

  await t.test("stats report sales, returns and commission owed for the company", async () => {
    const statsRes = await request(app)
      .get("/api/v1/shipping-company/stats")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(statsRes.status, 200);
    const stats = statsRes.body.stats;

    assert.equal(stats.orders.delivered, 1);
    assert.equal(stats.sales.grossSalesPiasters, checkout.body.order.subtotalPiasters);
    assert.ok(stats.sales.deliveryFeesPiasters > 0);
    assert.ok(stats.sales.commissionPiasters > 0);
    assert.equal(
      stats.sales.netToCompanyPiasters,
      stats.sales.deliveryFeesPiasters - stats.sales.commissionPiasters,
    );
    assert.equal(stats.owed.settledPiasters, stats.sales.commissionPiasters);
    assert.equal(stats.owed.outstandingPiasters, 0);
    assert.equal(stats.owed.pendingClaimPiasters, 0);
    assert.equal(stats.returns.stops, 0);

    const statsB = await request(app)
      .get("/api/v1/shipping-company/stats")
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(statsB.body.stats.orders.delivered, 0);
    assert.equal(statsB.body.stats.owed.outstandingPiasters, 0);
  });

  await t.test("the delivery fee is the company's and only the commission is due to the platform", async () => {
    // A window nothing else touches, so the deltas below belong to this one order.
    const window = "from=2025-06-01&to=2025-06-08";

    const statsBefore = await request(app)
      .get(`/api/v1/shipping-company/stats?${window}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(statsBefore.status, 200);

    const backdated = new Date("2025-06-02T12:00:00+02:00");
    await db
      .update(parentOrders)
      .set({ deliveredAt: backdated })
      .where(eq(parentOrders.id, orderId));
    await db
      .update(financialLedger)
      .set({ createdAt: backdated })
      .where(eq(financialLedger.parentOrderId, orderId));

    const [feeRow] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED),
        ),
      );
    const [commissionRow] = await db
      .select()
      .from(financialLedger)
      .where(
        and(
          eq(financialLedger.parentOrderId, orderId),
          eq(financialLedger.entryType, LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED),
        ),
      );

    // Ownership is frozen on the row, not derived from whoever drives for the company today.
    assert.equal(feeRow.shippingCompanyId, companyAId);
    assert.equal(commissionRow.shippingCompanyId, companyAId);
    // The fee is the company's revenue and never enters a claim; the commission is what settles.
    assert.equal(feeRow.commissionClaimId, null);
    assert.ok(commissionRow.commissionClaimId !== null);

    const statsAfter = await request(app)
      .get(`/api/v1/shipping-company/stats?${window}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(statsAfter.status, 200);
    const companyAfter = statsAfter.body.stats;

    // Company side: the fee is revenue, the commission is owed.
    const companyFeesDelta =
      companyAfter.sales.deliveryFeesPiasters -
      statsBefore.body.stats.sales.deliveryFeesPiasters;
    const companyCommissionDelta =
      companyAfter.sales.commissionPiasters - statsBefore.body.stats.sales.commissionPiasters;
    assert.equal(companyFeesDelta, feeRow.amountPiasters);
    assert.equal(companyCommissionDelta, commissionRow.amountPiasters);
    assert.equal(
      companyAfter.sales.netToCompanyPiasters -
        statsBefore.body.stats.sales.netToCompanyPiasters,
      feeRow.amountPiasters - commissionRow.amountPiasters,
    );

    // Both sides read the same order: goods plus fee is what the customer paid.
    assert.equal(
      feeRow.amountPiasters + checkout.body.order.subtotalPiasters,
      checkout.body.order.totalCustomerDuePiasters,
    );
  });

  await t.test("the driver page carries his data, his delivered and his returned counts", async () => {
    // The driver sets a birthdate from his own profile; the page shows the age, not the date only.
    const birth = await request(app)
      .patch("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ birthDate: "1999-02-07" });
    assert.equal(birth.status, 200, JSON.stringify(birth.body));

    const detail = await request(app)
      .get(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));

    assert.equal(detail.body.driver.id, driverId);
    assert.equal(detail.body.driver.phone, driverPhone);
    assert.equal(detail.body.driver.vehicleType, "motorcycle");
    assert.equal(detail.body.driver.isActive, true);
    assert.equal(detail.body.driver.birthDate, "1999-02-07");
    assert.equal(detail.body.driver.age, 27);
    // He arrived at the stop earlier, so his last position is the one he sent.
    assert.equal(detail.body.driver.lastLocation.lat, 31.189);
    assert.equal(detail.body.driver.lastLocation.lng, 31.301);

    assert.equal(detail.body.stats.deliveredOrders, 1);
    assert.equal(detail.body.stats.returnedOrders, 0);
    assert.equal(detail.body.stats.returnedStops, 0);
    assert.equal(detail.body.stats.activeOrders, 0);
    assert.equal(detail.body.stats.cancelledOrders, 0);

    // Same definition as the company stats, which report this single driver's work. A wide window,
    // because the fee test above backdated this order's delivery into 2025.
    const companyStats = await request(app)
      .get("/api/v1/shipping-company/stats?from=2025-01-01&to=2026-12-31")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(detail.body.stats.deliveredOrders, companyStats.body.stats.orders.delivered);
    assert.equal(detail.body.stats.returnedOrders, companyStats.body.stats.orders.returned);

    // Another company gets a 404, a customer is refused outright.
    const otherCompany = await request(app)
      .get(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(otherCompany.status, 404);

    const asCustomer = await request(app)
      .get(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(asCustomer.status, 403);

    // The orders list filters by driver, and cannot be pointed at another company's driver.
    const hisOrders = await request(app)
      .get(`/api/v1/shipping-company/orders?driverId=${driverId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(hisOrders.status, 200, JSON.stringify(hisOrders.body));
    assert.equal(hisOrders.body.orders.length, 1);
    assert.equal(hisOrders.body.orders[0].driverId, driverId);

    const notHis = await request(app)
      .get("/api/v1/shipping-company/orders?driverId=999999")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(notHis.body.orders.length, 0);

    // The order comes back: delivered stops counting as delivered, the stop counts as a return.
    await db
      .update(orderStops)
      .set({ status: STOP_STATUSES.RETURNED, returnedAt: new Date() })
      .where(eq(orderStops.id, stopId));
    await db
      .update(parentOrders)
      .set({ status: PARENT_ORDER_STATUSES.RETURNED })
      .where(eq(parentOrders.id, orderId));

    const afterReturn = await request(app)
      .get(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(afterReturn.body.stats.deliveredOrders, 0);
    assert.equal(afterReturn.body.stats.returnedOrders, 1);
    assert.equal(afterReturn.body.stats.returnedStops, 1);
  });

  await t.test("the admin order list shows every status with company, driver and amounts", async () => {
    const list = await request(app)
      .get("/api/v1/admin/orders?limit=100")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(list.body.total >= 1);

    const row = list.body.orders.find((o: { id: number }) => o.id === orderId);
    assert.ok(row, "the order should be in the admin list");
    assert.equal(row.orderNumber, checkout.body.order.orderNumber);
    assert.equal(row.status, "returned");
    assert.equal(row.companyId, companyAId);
    assert.equal(row.companyName, "Nabroh Logistics");
    assert.equal(row.driverId, driverId);
    assert.equal(row.driverName, "سائق الشركة");
    assert.equal(row.areaNameAr, "مدينة نبروه");
    assert.equal(row.storesCount, 1);
    assert.equal(row.customerTotalPiasters, checkout.body.order.totalCustomerDuePiasters);
    assert.equal(
      row.commissionPiasters,
      (await orderRowById(checkout.body.order.id)).totalPlatformCommissionPiasters,
    );

    // Every status is reachable, cancelled included, and the filters narrow rather than widen.
    const byStatus = await request(app)
      .get("/api/v1/admin/orders?status=returned&limit=100")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(byStatus.status, 200);
    assert.ok(byStatus.body.orders.some((o: { id: number }) => o.id === orderId));

    const cancelledOnly = await request(app)
      .get("/api/v1/admin/orders?status=cancelled&limit=100")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(cancelledOnly.status, 200);
    assert.ok(cancelledOnly.body.orders.every((o: { status: string }) => o.status === "cancelled"));

    const byCompany = await request(app)
      .get(`/api/v1/admin/orders?companyId=${companyAId}&limit=100`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.ok(byCompany.body.orders.some((o: { id: number }) => o.id === orderId));

    const otherCompany = await request(app)
      .get(`/api/v1/admin/orders?companyId=${companyBId}&limit=100`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(
      otherCompany.body.orders.some((o: { id: number }) => o.id === orderId),
      false,
    );

    const byDriver = await request(app)
      .get(`/api/v1/admin/orders?driverId=${driverId}&limit=100`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.ok(byDriver.body.orders.every((o: { driverId: number }) => o.driverId === driverId));

    const paged = await request(app)
      .get("/api/v1/admin/orders?limit=1&offset=0")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(paged.body.orders.length, 1);
    assert.equal(paged.body.limit, 1);
    assert.ok(paged.body.total >= 1);

    const asCompany = await request(app)
      .get("/api/v1/admin/orders")
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(asCompany.status, 403);
  });

  await t.test("reassignment stops the moment the driver takes goods", async () => {
    // A second driver in the same company, on duty.
    const secondPhone = `011${suffix(7)}`;
    const second = await request(app)
      .post("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "سائق تاني", phone: secondPhone });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const secondDriverId = second.body.driver.id as number;
    await request(app)
      .patch(`/api/v1/shipping-company/drivers/${secondDriverId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ isAvailable: true });
    const secondSession = await loginStaff(secondPhone, secondPhone);

    await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);
    await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const freshOrderId = checkout.body.order.id as number;
    const freshStopId = checkout.body.stops[0].id as number;
    await request(app)
      .post(`/api/v1/store/stops/${freshStopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);

    // The company assigns it, and before any pickup the admin can still repair the assignment.
    const assigned = await request(app)
      .post(`/api/v1/shipping-company/orders/${freshOrderId}/assign-driver`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ driverId: secondDriverId });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

    const before = await request(app)
      .post(`/api/v1/admin/orders/${freshOrderId}/reassign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ newDriverId: driverId });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.order.driverId, driverId);

    const arrived = await request(app)
      .post(`/api/v1/driver/stops/${freshStopId}/arrive`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ lat: 31.189, lng: 31.301 });
    assert.equal(arrived.status, 200);
    const picked = await request(app)
      .post(`/api/v1/store/stops/${freshStopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrived.body.pickupCode });
    assert.equal(picked.status, 200);

    // He is holding the store's goods now: the order stays with him.
    const after = await request(app)
      .post(`/api/v1/admin/orders/${freshOrderId}/reassign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ newDriverId: secondDriverId });
    assert.equal(after.status, 409);
    assert.equal(after.body.error.code, "GOODS_ALREADY_PICKED_UP");

    // And the company cannot hand it to anyone either.
    const companyTry = await request(app)
      .patch(`/api/v1/shipping-company/orders/${freshOrderId}/reassign-driver`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ driverId: secondDriverId });
    assert.equal(companyTry.status, 409);
    assert.equal(companyTry.body.error.code, "GOODS_ALREADY_PICKED_UP");

    const detail = await request(app)
      .get(`/api/v1/shipping-company/orders/${freshOrderId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(detail.body.order.hasPickedUpStops, true);
    assert.equal(detail.body.order.canReassign, false);
  });
});

test("Shipping company: optional password, address block and reverse geocoding", async (t) => {
  const base = String(Date.now()).slice(-7);
  const suffix = (n: number) => `${base}${n}`;
  const phoneDefault = `015${suffix(1)}`;
  const phoneExplicit = `012${suffix(2)}`;
  const phoneAddressed = `011${suffix(3)}`;

  await t.test("an omitted password starts the account on its phone number and is flagged", async () => {
    const created = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Phone Login Co", companyName: "Phone Login Co", phone: phoneDefault });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.company.hasDefaultPassword, true);
    assert.equal(created.body.company.governorate, null);
    assert.equal(created.body.company.lat, null);

    const login = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone: phoneDefault, password: phoneDefault });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.user.hasDefaultPassword, true);

    const token = login.body.accessToken as string;
    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${token}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.company.hasDefaultPassword, true);
    assert.equal(me.body.company.addressText, null);
  });

  await t.test("an explicit password is not the default and is not flagged", async () => {
    const created = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Chosen Password Co",
        companyName: "Chosen Password Co",
        phone: phoneExplicit,
        password: "Chosen@123456",
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.company.hasDefaultPassword, false);

    const login = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone: phoneExplicit, password: "Chosen@123456" });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.hasDefaultPassword, false);
  });

  let addressedToken = "";
  await t.test("the address block is stored and returned on the company profile", async () => {
    const created = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Address Co",
        companyName: "Address Co",
        phone: phoneAddressed,
        password: "Address@123456",
        governorate: "dakahlia",
        city: "المنصورة",
        addressText: "شارع الجيش، أمام المستشفى",
        lat: 31.0409,
        lng: 31.3785,
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.company.governorate, "dakahlia");
    assert.equal(created.body.company.lat, 31.0409);

    addressedToken = await loginStaff(phoneAddressed, "Address@123456");
    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${addressedToken}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.company.governorate, "dakahlia");
    assert.equal(me.body.company.city, "المنصورة");
    assert.equal(me.body.company.addressText, "شارع الجيش، أمام المستشفى");
    assert.equal(me.body.company.lat, 31.0409);
    assert.equal(me.body.company.lng, 31.3785);

    const list = await request(app)
      .get("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`);
    const mine = list.body.companies.find((c: { phone: string }) => c.phone === phoneAddressed);
    assert.equal(mine.governorate, "dakahlia");
    assert.equal(mine.city, "المنصورة");
  });

  await t.test("a bad governorate, or half a pin, is rejected", async () => {
    const badGovernorate = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Bad Gov Co",
        companyName: "Bad Gov Co",
        phone: `010${suffix(4)}`,
        governorate: "atlantis",
      });
    assert.equal(badGovernorate.status, 400, JSON.stringify(badGovernorate.body));

    const halfPin = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Half Pin Co",
        companyName: "Half Pin Co",
        phone: `010${suffix(5)}`,
        lat: 31.04,
      });
    assert.equal(halfPin.status, 400, JSON.stringify(halfPin.body));

    const shortPassword = await request(app)
      .post("/api/v1/admin/shipping-companies")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Short Pass Co",
        companyName: "Short Pass Co",
        phone: `010${suffix(6)}`,
        password: "123",
      });
    assert.equal(shortPassword.status, 400, JSON.stringify(shortPassword.body));
  });

  await t.test("the governorate list is served to the admin and closed to customers", async () => {
    const res = await request(app)
      .get("/api/v1/geo/governorates")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.governorates.length, 27);
    const dakahlia = res.body.governorates.find((g: { code: string }) => g.code === "dakahlia");
    assert.equal(dakahlia.nameEn, "Dakahlia");
    assert.equal(dakahlia.nameAr, "الدقهلية");

    const customer = await loginCustomer(`011${suffix(7)}`, "عميل الجغرافيا");
    const denied = await request(app)
      .get("/api/v1/geo/governorates")
      .set("Authorization", `Bearer ${customer.accessToken}`);
    assert.equal(denied.status, 403);
  });

  await t.test("reverse geocoding fills the form from the coordinates", async () => {
    const realFetch = globalThis.fetch;
    let requestedUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          display_name: "شارع الجيش، نبروه، مركز طلخا، الدقهلية، مصر",
          address: {
            road: "شارع الجيش",
            town: "Nabroh",
            county: "Talkha",
            state: "Dakahlia Governorate",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const res = await request(app)
        .get("/api/v1/geo/reverse?lat=31.0899&lng=31.3005")
        .set("Authorization", `Bearer ${addressedToken}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.resolved, true);
      assert.equal(res.body.governorate, "dakahlia");
      assert.equal(res.body.city, "Nabroh");
      assert.equal(res.body.addressText, "شارع الجيش، نبروه، مركز طلخا، الدقهلية، مصر");
      assert.equal(res.body.lat, 31.0899);
      assert.ok(requestedUrl.includes("nominatim.openstreetmap.org/reverse"));
      assert.ok(requestedUrl.includes("lat=31.089900"));
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await t.test("a failed lookup still answers 200 with resolved false", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    try {
      const res = await request(app)
        .get("/api/v1/geo/reverse?lat=30.0444&lng=31.2357")
        .set("Authorization", `Bearer ${addressedToken}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.resolved, false);
      assert.equal(res.body.governorate, null);
      assert.equal(res.body.city, null);
      assert.equal(res.body.addressText, null);
    } finally {
      globalThis.fetch = realFetch;
    }

    const missing = await request(app)
      .get("/api/v1/geo/reverse?lat=30.0444")
      .set("Authorization", `Bearer ${addressedToken}`);
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
  });
});

test("Shipping company: first-login nudge and address editing", async (t) => {
  const base = String(Date.now()).slice(-7);
  const suffix = (n: number) => `${base}${n}`;
  const phone = `015${suffix(1)}`;

  const created = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "Nudge Co", companyName: "Nudge Co", phone });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const login = await request(app)
    .post("/api/v1/auth/staff/login")
    .send({ phone, password: phone });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.accessToken as string;

  await t.test("a fresh company is flagged as default password and no address", async () => {
    assert.equal(login.body.user.hasDefaultPassword, true);
    assert.equal(login.body.user.hasAddress, false);

    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${token}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.company.hasDefaultPassword, true);
    assert.equal(me.body.company.hasAddress, false);
  });

  await t.test("a driver login reports no address fact at all", async () => {
    const driverPhone = `010${suffix(2)}`;
    const makeDriver = await request(app)
      .post("/api/v1/shipping-company/drivers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "سائق التنبيه", phone: driverPhone });
    assert.equal(makeDriver.status, 201, JSON.stringify(makeDriver.body));

    const driverLogin = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone: driverPhone, password: driverPhone });
    assert.equal(driverLogin.status, 200, JSON.stringify(driverLogin.body));
    assert.equal(driverLogin.body.user.hasAddress, null);
    assert.equal(driverLogin.body.user.hasDefaultPassword, true);
  });

  await t.test("the company fills its address from its profile", async () => {
    const partial = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ governorate: "dakahlia", city: "طلخا" });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    // Governorate and city alone are not an address yet.
    assert.equal(partial.body.hasAddress, false);

    const filled = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ addressText: "شارع بورسعيد، طلخا", lat: 31.0539, lng: 31.3767 });
    assert.equal(filled.status, 200, JSON.stringify(filled.body));
    assert.equal(filled.body.hasAddress, true);
    assert.equal(filled.body.address.city, "طلخا");

    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${token}`);
    assert.equal(me.body.company.hasAddress, true);
    assert.equal(me.body.company.governorate, "dakahlia");
    assert.equal(me.body.company.addressText, "شارع بورسعيد، طلخا");
    assert.equal(me.body.company.lat, 31.0539);

    const relogin = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone, password: phone });
    assert.equal(relogin.body.user.hasAddress, true);
    assert.equal(relogin.body.user.hasDefaultPassword, true);
  });

  await t.test("a partial edit keeps what it does not mention", async () => {
    const res = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ city: "المنصورة" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.address.city, "المنصورة");
    assert.equal(res.body.address.governorate, "dakahlia");
    assert.equal(res.body.address.addressText, "شارع بورسعيد، طلخا");
    assert.equal(res.body.hasAddress, true);
  });

  await t.test("the address can be cleared, and a half pin is refused", async () => {
    const halfPin = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: null });
    assert.equal(halfPin.status, 400, JSON.stringify(halfPin.body));

    const badGovernorate = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ governorate: "atlantis" });
    assert.equal(badGovernorate.status, 400, JSON.stringify(badGovernorate.body));

    const empty = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    assert.equal(empty.status, 400, JSON.stringify(empty.body));

    const cleared = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${token}`)
      .send({ governorate: null, city: null, addressText: null, lat: null, lng: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.hasAddress, false);
    assert.equal(cleared.body.address.governorate, null);
    assert.equal(cleared.body.address.lat, null);
  });

  await t.test("the company changes its own password and signs other devices out", async () => {
    const sessionLogin = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone, password: phone });
    assert.equal(sessionLogin.status, 200, JSON.stringify(sessionLogin.body));
    assert.equal(sessionLogin.body.user.hasDefaultPassword, true);
    const sessionToken = sessionLogin.body.accessToken as string;
    const oldRefresh = sessionLogin.body.refreshToken as string;
    assert.ok(oldRefresh);

    const wrong = await request(app)
      .patch("/api/v1/shipping-company/me/password")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ currentPassword: "not-the-password", newPassword: "Company@987654" });
    assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
    assert.equal(wrong.body.error.code, "INVALID_PASSWORD");

    const short = await request(app)
      .patch("/api/v1/shipping-company/me/password")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ currentPassword: phone, newPassword: "123" });
    assert.equal(short.status, 400, JSON.stringify(short.body));

    const changed = await request(app)
      .patch("/api/v1/shipping-company/me/password")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ currentPassword: phone, newPassword: "Company@987654" });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.hasDefaultPassword, false);

    // the refresh token issued before the change is gone
    const staleRefresh = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: oldRefresh });
    assert.equal(staleRefresh.status, 401, JSON.stringify(staleRefresh.body));

    // the phone is no longer the password, the new one is
    const oldPassword = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone, password: phone });
    assert.equal(oldPassword.status, 401, JSON.stringify(oldPassword.body));

    const fresh = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone, password: "Company@987654" });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.user.hasDefaultPassword, false);

    const meAfter = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${fresh.body.accessToken}`);
    assert.equal(meAfter.body.company.hasDefaultPassword, false);
  });

  await t.test("another role cannot edit a company address", async () => {
    const customer = await loginCustomer(`011${suffix(3)}`, "عميل العنوان");
    const denied = await request(app)
      .patch("/api/v1/shipping-company/me/address")
      .set("Authorization", `Bearer ${customer.accessToken}`)
      .send({ city: "المنصورة" });
    assert.equal(denied.status, 403);
  });
});

test("Driver account: created by the company with the phone as password, edits profile and password", async (t) => {
  await t.test("the admin driver-creation route is gone", async () => {
    const res = await request(app)
      .post("/api/v1/admin/drivers")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "سائق من الأدمن", phone: "01099999998" });
    assert.equal(res.status, 404);
  });

  await t.test("profile starts empty, birthdate and photo are optional and editable", async () => {
    const before = await request(app)
      .get("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(before.status, 200);
    assert.equal(before.body.profile.birthDate, null);
    assert.equal(before.body.profile.age, null);
    assert.equal(before.body.profile.photoUrl, null);
    assert.equal(before.body.profile.phone, driver1Phone);
    assert.equal(before.body.profile.hasDefaultPassword, true);

    const aged = await request(app)
      .patch("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ birthDate: "2000-05-10" });
    assert.equal(aged.status, 200);
    assert.equal(aged.body.profile.birthDate, "2000-05-10");

    // Independent age computation: the API must derive it from the date, not store it.
    const born = new Date("2000-05-10T00:00:00Z");
    const today = new Date();
    let expectedAge = today.getUTCFullYear() - born.getUTCFullYear();
    const hadBirthday =
      today.getUTCMonth() > born.getUTCMonth() ||
      (today.getUTCMonth() === born.getUTCMonth() && today.getUTCDate() >= born.getUTCDate());
    if (!hadBirthday) expectedAge -= 1;
    assert.equal(aged.body.profile.age, expectedAge);

    const readBack = await request(app)
      .get("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(readBack.body.profile.age, expectedAge);

    const tooYoung = await request(app)
      .patch("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ birthDate: "2020-01-01" });
    assert.equal(tooYoung.status, 400);

    const inTheFuture = await request(app)
      .patch("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ birthDate: "2030-01-01" });
    assert.equal(inTheFuture.status, 400);

    const notADate = await request(app)
      .patch("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ birthDate: "10/05/2000" });
    assert.equal(notADate.status, 400);

    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();
    const uploaded = await request(app)
      .post("/api/v1/driver/profile/photo")
      .set("Authorization", `Bearer ${driver1Token}`)
      .attach("photo", png, "driver.png");
    assert.equal(uploaded.status, 200);
    assert.match(uploaded.body.photoUrl, /^\/uploads\/drivers\//);

    const after = await request(app)
      .get("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(after.body.profile.age, expectedAge);
    assert.equal(after.body.profile.photoUrl, uploaded.body.photoUrl);
  });

  await t.test("the driver changes the default phone password", async () => {
    const defaultLogin = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone: driver1Phone, password: driver1Phone });
    assert.equal(defaultLogin.status, 200);
    assert.equal(defaultLogin.body.user.hasDefaultPassword, true);

    const wrong = await request(app)
      .patch("/api/v1/driver/password")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ currentPassword: "not-the-password", newPassword: "NewPass@123" });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error.code, "INVALID_PASSWORD");

    const changed = await request(app)
      .patch("/api/v1/driver/password")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ currentPassword: driver1Phone, newPassword: "NewPass@123" });
    assert.equal(changed.status, 200);

    // the phone no longer works, the new password does
    await assert.rejects(() => loginStaff(driver1Phone, driver1Phone));
    const fresh = await loginStaff(driver1Phone, "NewPass@123");
    assert.ok(fresh);

    // and the account no longer reports a default password, on login or on the profile
    const changedLogin = await request(app)
      .post("/api/v1/auth/staff/login")
      .send({ phone: driver1Phone, password: "NewPass@123" });
    assert.equal(changedLogin.status, 200);
    assert.equal(changedLogin.body.user.hasDefaultPassword, false);

    const profileAfter = await request(app)
      .get("/api/v1/driver/profile")
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(profileAfter.body.profile.hasDefaultPassword, false);
  });
});

test("Commission is settled in full, so nothing is ever carried into a later period", async (t) => {
  await db.execute(
    sql`TRUNCATE TABLE shipping_company_commission_claims, financial_ledger RESTART IDENTITY`,
  );

  const base = String(Date.now()).slice(-7);
  const companyPhone = `015${base}1`;
  const companyPassword = "Carry@123456";

  const companyRes = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Carry Logistics",
      companyName: "Carry Logistics",
      phone: companyPhone,
      password: companyPassword,
    });
  assert.equal(companyRes.status, 201);
  const companyId = companyRes.body.company.id as number;
  const companyToken = await loginStaff(companyPhone, companyPassword);

  const insertRow = async (amountPiasters: number, createdAt: string) => {
    const [row] = await db
      .insert(financialLedger)
      .values({
        shippingCompanyId: companyId,
        accountScope: "platform",
        entryType: LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
        amountPiasters,
        note: "carry fixture",
        createdAt: new Date(createdAt),
      })
      .returning();
    return row;
  };

  // Two weeks of commission, and one week left unclaimed for a while.
  await insertRow(600, "2026-11-03T12:00:00+02:00");
  await insertRow(400, "2026-11-10T12:00:00+02:00");

  await t.test("one claim takes both weeks, so no week can be left behind", async () => {
    const summary = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(summary.body.commission.outstandingPiasters, 1000);
    assert.equal(summary.body.commission.byWeek.length, 2);

    const claim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(claim.status, 201);
    assert.equal(claim.body.claim.amountPiasters, 1000);
    assert.equal(claim.body.claim.entryCount, 2);

    const accepted = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claim.body.claim.id}/accept`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(accepted.status, 200);

    const after = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(after.body.commission.outstandingPiasters, 0);
    assert.equal(after.body.commission.byWeek.length, 0);
    assert.equal(after.body.commission.canClaim, false);
  });

  await t.test("a rejection settles nothing, so the whole balance is still there to claim again", async () => {
    await insertRow(250, "2026-11-17T12:00:00+02:00");

    const claim = await request(app)
      .post("/api/v1/shipping-company/commission/claims")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(claim.status, 201);
    assert.equal(claim.body.claim.amountPiasters, 250);

    const rejected = await request(app)
      .patch(`/api/v1/admin/commission/claims/${claim.body.claim.id}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "المبلغ لم يصل" });
    assert.equal(rejected.status, 200);

    const stillOwed = await request(app)
      .get("/api/v1/shipping-company/commission")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(stillOwed.body.commission.outstandingPiasters, 250);

    // Nothing was settled by the rejection: no row carries a claim id.
    const settledRows = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.commissionClaimId, claim.body.claim.id));
    assert.equal(settledRows.length, 0);
  });
});

test("Driver flow: assigned work only, customer hidden until the last pickup, company can swap the driver", async (t) => {
  const base = String(Date.now()).slice(-7);
  const companyPhone = `015${base}1`;
  const otherCompanyPhone = `015${base}2`;
  const driverAPhone = `012${base}3`;
  const driverBPhone = `012${base}4`;
  const outsiderPhone = `012${base}5`;

  const company = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "Flow Co", companyName: "Flow Co", phone: companyPhone, password: "Flow@123456" });
  assert.equal(company.status, 201, JSON.stringify(company.body));
  const companyToken = await loginStaff(companyPhone, "Flow@123456");

  const otherCompany = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Other Flow Co",
      companyName: "Other Flow Co",
      phone: otherCompanyPhone,
      password: "Flow@123456",
    });
  assert.equal(otherCompany.status, 201, JSON.stringify(otherCompany.body));
  const otherCompanyToken = await loginStaff(otherCompanyPhone, "Flow@123456");

  const driverA = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${companyToken}`)
    .send({ name: "سائق أ", phone: driverAPhone });
  assert.equal(driverA.status, 201);
  const driverAId = driverA.body.driver.id as number;
  const driverAToken = await loginStaff(driverAPhone, driverAPhone);

  const driverB = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${companyToken}`)
    .send({ name: "سائق ب", phone: driverBPhone });
  assert.equal(driverB.status, 201);
  const driverBId = driverB.body.driver.id as number;

  const outsider = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${otherCompanyToken}`)
    .send({ name: "سائق غريب", phone: outsiderPhone });
  assert.equal(outsider.status, 201);
  const outsiderId = outsider.body.driver.id as number;

  for (const [token, driverId] of [
    [companyToken, driverAId],
    [companyToken, driverBId],
    [otherCompanyToken, outsiderId],
  ] as Array<[string, number]>) {
    const on = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverId}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ isAvailable: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  }

  let seq = 0;
  const makeReadyOrder = async (customerName: string) => {
    seq += 1;
    const customerPhone = `010${base}${seq}`.slice(0, 11);
    const cust = await loginCustomer(customerPhone, customerName);
    const addrRes = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({
        areaId: nabrohAreaId,
        label: "البيت",
        street: "شارع الجيش",
        lat: 31.189,
        lng: 31.301,
        isDefault: true,
      });
    await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addrRes.body.address.id });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const stopId = checkout.body.stops[0].id as number;
    const accepted = await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    return { orderId: checkout.body.order.id as number, stopId, customerPhone, customerName };
  };

  const order = await makeReadyOrder("عميل مسار السواق");

  await t.test("a driver sees nothing until the company assigns, and then only that order", async () => {
    const before = await request(app)
      .get("/api/v1/driver/orders/active")
      .set("Authorization", `Bearer ${driverAToken}`);
    assert.equal(before.status, 200);
    assert.equal(before.body.orders.length, 0);

    const assigned = await request(app)
      .post(`/api/v1/shipping-company/orders/${order.orderId}/assign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverAId });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

    const after = await request(app)
      .get("/api/v1/driver/orders/active")
      .set("Authorization", `Bearer ${driverAToken}`);
    assert.equal(after.status, 200);
    assert.equal(after.body.orders.length, 1);
    const mine = after.body.orders[0];
    assert.equal(mine.id, order.orderId);
    assert.equal(mine.status, "driver_assigned");
    assert.deepEqual(mine.pickupProgress, { pickedUpStops: 0, totalStops: 1 });
    // The customer is not in the payload yet, but the store is.
    assert.equal(mine.addressSnapshot, null);
    assert.equal(mine.customer, null);
    assert.equal(mine.stops[0].storeName.length > 0, true);
    assert.equal(mine.stops[0].driverPayStorePiasters > 0, true);
    assert.equal(typeof mine.stops[0].stopCode, "string");
  });

  await t.test("the customer appears only once the last pickup OTP is verified", async () => {
    const arrived = await request(app)
      .post(`/api/v1/driver/stops/${order.stopId}/arrive`)
      .set("Authorization", `Bearer ${driverAToken}`)
      .send({ lat: 31.189, lng: 31.301 });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.body));

    // Still in pickup: the address stays hidden even after arriving.
    const inPickup = await request(app)
      .get("/api/v1/driver/orders/active")
      .set("Authorization", `Bearer ${driverAToken}`);
    assert.equal(inPickup.body.orders[0].status, "driver_assigned");
    assert.equal(inPickup.body.orders[0].addressSnapshot, null);
    assert.equal(inPickup.body.orders[0].customer, null);

    const verified = await request(app)
      .post(`/api/v1/store/stops/${order.stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrived.body.pickupCode });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));

    const unlocked = await request(app)
      .get("/api/v1/driver/orders/active")
      .set("Authorization", `Bearer ${driverAToken}`);
    const current = unlocked.body.orders[0];
    assert.equal(current.status, "out_for_delivery");
    assert.equal(current.pickupProgress.pickedUpStops, 1);
    assert.equal(current.pickupProgress.totalStops, 1);
    assert.equal(current.addressSnapshot.street, "شارع الجيش");
    assert.equal(current.addressSnapshot.lat, 31.189);
    assert.equal(current.customer.name, order.customerName);
    assert.equal(current.customer.phone, order.customerPhone);
  });

  await t.test("the company swaps the driver before delivery", async () => {
    const second = await makeReadyOrder("عميل التبديل");
    await request(app)
      .post(`/api/v1/shipping-company/orders/${second.orderId}/assign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverAId });

    const swapped = await request(app)
      .patch(`/api/v1/shipping-company/orders/${second.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverBId });
    assert.equal(swapped.status, 200, JSON.stringify(swapped.body));
    assert.equal(swapped.body.order.driverId, driverBId);
    assert.equal(swapped.body.order.previousDriverId, driverAId);

    const sameAgain = await request(app)
      .patch(`/api/v1/shipping-company/orders/${second.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverBId });
    assert.equal(sameAgain.status, 400, JSON.stringify(sameAgain.body));
    assert.equal(sameAgain.body.error.code, "DRIVER_ALREADY_ASSIGNED");

    const outsiderDriver = await request(app)
      .patch(`/api/v1/shipping-company/orders/${second.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: outsiderId });
    assert.equal(outsiderDriver.status, 404);

    const otherCompanyOrder = await request(app)
      .patch(`/api/v1/shipping-company/orders/${second.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${otherCompanyToken}`)
      .send({ driverId: outsiderId });
    assert.equal(otherCompanyOrder.status, 404);

    // The order the first driver already picked up is past the swap window, and says why.
    const tooLate = await request(app)
      .patch(`/api/v1/shipping-company/orders/${order.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverBId });
    assert.equal(tooLate.status, 409, JSON.stringify(tooLate.body));
    assert.equal(tooLate.body.error.code, "GOODS_ALREADY_PICKED_UP");
  });

  await t.test("the admin repairs assignments but no longer dispatches", async () => {
    const waiting = await makeReadyOrder("عميل الأدمن");

    const adminDispatch = await request(app)
      .post(`/api/v1/admin/orders/${waiting.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ newDriverId: driverAId });
    assert.equal(adminDispatch.status, 400, JSON.stringify(adminDispatch.body));
    assert.equal(adminDispatch.body.error.code, "INVALID_ORDER_STATE");

    await request(app)
      .post(`/api/v1/shipping-company/orders/${waiting.orderId}/assign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: driverAId });

    const adminRepair = await request(app)
      .post(`/api/v1/admin/orders/${waiting.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ newDriverId: driverBId });
    assert.equal(adminRepair.status, 200, JSON.stringify(adminRepair.body));
    assert.equal(adminRepair.body.order.driverId, driverBId);
  });

  await t.test("availability is the company's call, not the driver's", async () => {
    // The driver no longer has a route to mark himself available.
    const denied = await request(app)
      .patch("/api/v1/driver/availability")
      .set("Authorization", `Bearer ${driverAToken}`)
      .send({ isAvailable: true });
    assert.equal(denied.status, 404);
    assert.equal(denied.body.error.code, "ROUTE_NOT_FOUND");

    const on = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverAId}`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ isAvailable: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.driver.isAvailable, true);

    const me = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(me.body.company.availableDriversCount, 2);

    const detail = await request(app)
      .get(`/api/v1/shipping-company/drivers/${driverAId}`)
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(detail.body.driver.isAvailable, true);

    // Deactivating and the vehicle type still work alongside it.
    const both = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${driverAId}`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ isAvailable: false, vehicleType: "car" });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.equal(both.body.driver.isAvailable, false);
    assert.equal(both.body.driver.vehicleType, "car");

    const meAfter = await request(app)
      .get("/api/v1/shipping-company/me")
      .set("Authorization", `Bearer ${companyToken}`);
    assert.equal(meAfter.body.company.availableDriversCount, 1);
  });
});

test("A driver who collects nothing: his company is nudged once, twenty minutes in", async (t) => {
  const base = String(Date.now()).slice(-7);
  const companyPhone = `011${base}1`;
  const driverPhone = `012${base}4`;
  const secondDriverPhone = `012${base}5`;

  const company = await request(app)
    .post("/api/v1/admin/shipping-companies")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "Nudge Co",
      companyName: "Nudge Co",
      phone: companyPhone,
      password: "Nudge@123456",
    });
  assert.equal(company.status, 201, JSON.stringify(company.body));
  const companyToken = await loginStaff(companyPhone, "Nudge@123456");

  const driver = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${companyToken}`)
    .send({ name: "سائق النقلة", phone: driverPhone });
  assert.equal(driver.status, 201, JSON.stringify(driver.body));
  const driverId = driver.body.driver.id as number;
  const driverToken = await loginStaff(driverPhone, driverPhone);

  const secondDriver = await request(app)
    .post("/api/v1/shipping-company/drivers")
    .set("Authorization", `Bearer ${companyToken}`)
    .send({ name: "سائق البديل", phone: secondDriverPhone });
  assert.equal(secondDriver.status, 201, JSON.stringify(secondDriver.body));
  const secondDriverId = secondDriver.body.driver.id as number;

  for (const id of [driverId, secondDriverId]) {
    const on = await request(app)
      .patch(`/api/v1/shipping-company/drivers/${id}`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ isAvailable: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  }

  const [driverRow] = await db
    .select({ companyId: users.shippingCompanyId })
    .from(users)
    .where(eq(users.id, driverId));
  const companyUserId = driverRow.companyId as number;
  assert.equal(typeof companyUserId, "number");

  let seq = 0;
  const makeReadyOrder = async (customerName: string) => {
    seq += 1;
    const customerPhone = `010${base}${seq}`.slice(0, 11);
    const cust = await loginCustomer(customerPhone, customerName);
    const addrRes = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({
        areaId: nabrohAreaId,
        label: "البيت",
        street: "شارع الجيش",
        lat: 31.189,
        lng: 31.301,
        isDefault: true,
      });
    await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addrRes.body.address.id });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const stopId = checkout.body.stops[0].id as number;
    const accepted = await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    return { orderId: checkout.body.order.id as number, stopId };
  };

  const orderState = async (orderId: number) => {
    const [row] = await db
      .select({
        status: parentOrders.status,
        driverId: parentOrders.driverId,
        assignedAt: parentOrders.driverAssignedAt,
        notifiedAt: parentOrders.driverNoPickupNotifiedAt,
      })
      .from(parentOrders)
      .where(eq(parentOrders.id, orderId));
    return row;
  };

  const assign = async (orderId: number, assignedDriverId: number) => {
    const res = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: assignedDriverId });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };

  const order = await makeReadyOrder("عميل النقلة");
  await assign(order.orderId, driverId);

  await t.test("the clock starts when the driver is given the order", async () => {
    const state = await orderState(order.orderId);
    assert.equal(state.driverId, driverId);
    assert.ok(state.assignedAt instanceof Date);
    assert.equal(state.notifiedAt, null);
  });

  await t.test("nothing is sent before the window closes", async () => {
    const early = await claimDriverPickupNudges(new Date(Date.now() + 19 * 60 * 1000));
    assert.equal(
      early.some((nudge) => nudge.parentOrderId === order.orderId),
      false,
    );
    assert.equal((await orderState(order.orderId)).notifiedAt, null);
  });

  await t.test("at twenty minutes the company is told, and nothing else moves", async () => {
    const due = await claimDriverPickupNudges(new Date(Date.now() + 20 * 60 * 1000 + 2_000));
    const mine = due.find((nudge) => nudge.parentOrderId === order.orderId);
    assert.ok(mine, "the order is due");
    // The nudge names the driver and goes to the company that owns him.
    assert.equal(mine.driverName, "سائق النقلة");
    assert.equal(mine.companyUserId, companyUserId);
    assert.equal(mine.minutesWaited, 20);

    const state = await orderState(order.orderId);
    assert.ok(state.notifiedAt instanceof Date);
    // No state change, no driver change, no reassignment.
    assert.equal(state.status, PARENT_ORDER_STATUSES.DRIVER_ASSIGNED);
    assert.equal(state.driverId, driverId);
  });

  await t.test("it never fires twice for the same assignment", async () => {
    const again = await claimDriverPickupNudges(new Date(Date.now() + 45 * 60 * 1000));
    assert.equal(
      again.some((nudge) => nudge.parentOrderId === order.orderId),
      false,
    );
  });

  await t.test("a driver who has collected something is left alone", async () => {
    const picked = await makeReadyOrder("عميل الاستلام");
    await assign(picked.orderId, driverId);

    const arrived = await request(app)
      .post(`/api/v1/driver/stops/${picked.stopId}/arrive`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ lat: 31.189, lng: 31.301 });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.body));
    const verified = await request(app)
      .post(`/api/v1/store/stops/${picked.stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrived.body.pickupCode });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));

    const due = await claimDriverPickupNudges(new Date(Date.now() + 25 * 60 * 1000));
    assert.equal(
      due.some((nudge) => nudge.parentOrderId === picked.orderId),
      false,
    );
    const state = await orderState(picked.orderId);
    assert.equal(state.status, PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY);
    assert.equal(state.notifiedAt, null);
  });

  await t.test("a new driver on the order starts the clock again", async () => {
    const swapped = await request(app)
      .patch(`/api/v1/shipping-company/orders/${order.orderId}/reassign-driver`)
      .set("Authorization", `Bearer ${companyToken}`)
      .send({ driverId: secondDriverId });
    assert.equal(swapped.status, 200, JSON.stringify(swapped.body));

    const state = await orderState(order.orderId);
    assert.equal(state.driverId, secondDriverId);
    assert.equal(state.notifiedAt, null);
    assert.ok((state.assignedAt as Date).getTime() > Date.now() - 60_000);

    const due = await claimDriverPickupNudges(new Date(Date.now() + 21 * 60 * 1000));
    const mine = due.find((nudge) => nudge.parentOrderId === order.orderId);
    assert.ok(mine);
    assert.equal(mine.driverName, "سائق البديل");
  });

  await t.test("the SLA poller runs the pass", async () => {
    const third = await makeReadyOrder("عميل المؤقت");
    await assign(third.orderId, driverId);

    const pass = await processPendingSlaEscalations(new Date(Date.now() + 25 * 60 * 1000));
    assert.ok(pass.driverPickupNudges >= 1);
    assert.ok((await orderState(third.orderId)).notifiedAt instanceof Date);
  });
});

test("Catalogue lifecycle: restore, cart reasons, drafts, review, merge and barcode matching", async (t) => {
  const base = String(Date.now()).slice(-7);
  const phone = (prefix: string, n: number) => `${prefix}${base}${n}`.slice(0, 11);

  const makeCategory = async (slug: string, nameAr: string) => {
    const res = await request(app)
      .post("/api/v1/admin/categories")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        slug: `${slug}-${base}`,
        nameAr,
        nameEn: slug,
        defaultCommissionBps: 1000,
        allowMultiStop: true,
        sortOrder: 91,
        isActive: true,
      });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.category.id as number;
  };

  const categoryId = await makeCategory("catalog", "اختبار الكتالوج");
  const otherCategoryId = await makeCategory("catalog-other", "تصنيف آخر");

  let storeSeq = 0;
  const makeStore = async (name: string, catId: number = categoryId) => {
    storeSeq += 1;
    const created = await request(app)
      .post("/api/v1/admin/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        categoryId: catId,
        name,
        phone: phone("010", storeSeq),
        addressText: "شارع بورسعيد، نبروه",
        lat: 31.19,
        lng: 31.3,
        ownerName: `صاحب ${name}`,
        ownerPhone: phone("011", storeSeq),
        ownerPassword: "Password@123",
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return {
      storeId: created.body.store.id as number,
      token: await loginStaff(created.body.ownerUser.phone, "Password@123"),
    };
  };

  let barcodeSeq = 0;
  const nextBarcode = () => {
    barcodeSeq += 1;
    return `62${base}${String(barcodeSeq).padStart(3, "0")}`;
  };

  const makeMaster = async (
    overrides: Partial<{ categoryId: number; barcode: string | null; nameAr: string; variants: unknown[] }> = {},
  ) => {
    const res = await request(app)
      .post("/api/v1/admin/master-products")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        categoryId: overrides.categoryId ?? categoryId,
        barcode: overrides.barcode === undefined ? nextBarcode() : overrides.barcode,
        nameAr: overrides.nameAr ?? "صنف كتالوج",
        unitType: "piece",
        variants: overrides.variants ?? [],
      });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.masterProduct as { id: number; barcode: string | null; nameAr: string; status: string };
  };

  const storeA = await makeStore("متجر الكتالوج أ");
  const storeB = await makeStore("متجر الكتالوج ب");
  const storeOther = await makeStore("متجر تصنيف آخر", otherCategoryId);

  const makeProduct = async (
    token: string,
    body: Record<string, unknown>,
  ) => {
    const res = await request(app)
      .post("/api/v1/store/products")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "صنف",
        unitType: "piece",
        variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 1000 }],
        ...body,
      });
    return res;
  };

  await t.test("an archived product can be restored and keeps its catalogue link", async () => {
    const entry = await makeMaster({ nameAr: "لبن اختبار" });
    const created = await makeProduct(storeA.token, { masterProductId: entry.id, name: "لبن اختبار" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const productId = created.body.product.id as number;
    assert.equal(created.body.product.masterProductId, entry.id);

    const archived = await request(app)
      .delete(`/api/v1/store/products/${productId}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(archived.status, 200, JSON.stringify(archived.body));

    const active = await request(app)
      .get("/api/v1/store/products")
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(
      active.body.products.some((p: { id: number }) => p.id === productId),
      false,
      "an archived product leaves the active list",
    );

    const archivedList = await request(app)
      .get("/api/v1/store/products/archived")
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(archivedList.status, 200, JSON.stringify(archivedList.body));
    const listed = archivedList.body.products.find((p: { id: number }) => p.id === productId);
    assert.ok(listed, "the archived product is listed");
    assert.equal(listed.masterProductId, entry.id, "the catalogue link survives archiving");

    const restored = await request(app)
      .post(`/api/v1/store/products/${productId}/restore`)
      .set("Authorization", `Bearer ${storeA.token}`)
      .send({});
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.product.isArchived, false);
    assert.equal(restored.body.product.isAvailable, false, "a restored product comes back paused");
    assert.equal(restored.body.product.masterProductId, entry.id);

    const activeAgain = await request(app)
      .get("/api/v1/store/products")
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.ok(activeAgain.body.products.some((p: { id: number }) => p.id === productId));

    const secondRestore = await request(app)
      .post(`/api/v1/store/products/${productId}/restore`)
      .set("Authorization", `Bearer ${storeA.token}`)
      .send({});
    assert.equal(secondRestore.status, 404);
    assert.equal(secondRestore.body.error.code, "ARCHIVED_PRODUCT_NOT_FOUND");
  });

  await t.test("a paused line stays in the cart with a reason and the rest stays valid", async () => {
    const keep = await makeProduct(storeA.token, {
      name: "صنف باقي",
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 1000 }],
    });
    const pause = await makeProduct(storeA.token, {
      name: "صنف يتوقف",
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 2000 }],
    });
    assert.equal(keep.status, 201, JSON.stringify(keep.body));
    assert.equal(pause.status, 201, JSON.stringify(pause.body));

    const cust = await loginCustomer(phone("015", 3), "عميل الكتالوج");
    for (const variantId of [keep.body.variants[0].id, pause.body.variants[0].id]) {
      const added = await request(app)
        .post("/api/v1/cart/items")
        .set("Authorization", `Bearer ${cust.accessToken}`)
        .send({ variantId, quantity: 1 });
      assert.equal(added.status, 200, JSON.stringify(added.body));
    }

    const paused = await request(app)
      .patch(`/api/v1/store/products/${pause.body.product.id}/availability`)
      .set("Authorization", `Bearer ${storeA.token}`)
      .send({ isAvailable: false });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));

    const cart = await request(app)
      .get("/api/v1/cart")
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(cart.status, 200, JSON.stringify(cart.body));
    const lines = cart.body.cart.stores.flatMap((group: { items: unknown[] }) => group.items) as Array<{
      variantId: number;
      isAvailable: boolean;
      unavailableReason: string | null;
      unavailableMessage: string | null;
    }>;
    assert.equal(lines.length, 2, "the paused line is not removed");
    const pausedLine = lines.find((line) => line.variantId === pause.body.variants[0].id)!;
    const keepLine = lines.find((line) => line.variantId === keep.body.variants[0].id)!;
    assert.equal(pausedLine.isAvailable, false);
    assert.equal(pausedLine.unavailableReason, "PRODUCT_PAUSED");
    assert.ok(pausedLine.unavailableMessage);
    assert.equal(keepLine.isAvailable, true);
    assert.equal(keepLine.unavailableReason, null);
    assert.equal(cart.body.cart.hasUnavailableItems, true);
    assert.equal(cart.body.cart.stores[0].hasUnavailableItems, true);

    const addr = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ areaId: nabrohAreaId, label: "البيت", street: "شارع الجيش", lat: 31.189, lng: 31.301, isDefault: true });
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addr.body.address.id, substitutionPreference: "refund" });
    assert.equal(checkout.status, 400);
    assert.equal(checkout.body.error.code, "PRODUCT_UNAVAILABLE");

    // Archiving says something different from pausing, so the app can word it properly.
    const archived = await request(app)
      .delete(`/api/v1/store/products/${pause.body.product.id}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(archived.status, 200);
    const cartAfter = await request(app)
      .get("/api/v1/cart")
      .set("Authorization", `Bearer ${cust.accessToken}`);
    const archivedLine = cartAfter.body.cart.stores
      .flatMap((group: { items: unknown[] }) => group.items)
      .find((line: { variantId: number }) => line.variantId === pause.body.variants[0].id) as {
      unavailableReason: string | null;
    };
    assert.equal(archivedLine.unavailableReason, "PRODUCT_ARCHIVED");
  });

  await t.test("a scan that creates a draft tells the admin, and the draft can be rejected", async () => {
    const barcode = nextBarcode();
    clearTestNotifications();

    const fetchMock = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            status: 1,
            product: { product_name_ar: "مربى مشمش", brands: "Test Brand", quantity: "500 g" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    let scan;
    try {
      scan = await request(app)
        .get(`/api/v1/store/catalog/barcode/${barcode}`)
        .set("Authorization", `Bearer ${storeA.token}`);
    } finally {
      fetchMock.mock.restore();
    }

    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.source, "open_food_facts");
    assert.equal(scan.body.masterProduct.status, "pending_review");
    assert.equal(scan.body.canLink, false, "a store cannot link an entry that is not approved");

    const draftId = scan.body.masterProduct.id as number;
    const adminNotices = getTestNotifications().filter(
      (notice) => notice.event === "admin:master_product_draft",
    );
    assert.equal(adminNotices.length, 1, "the admin is told once");
    assert.equal(adminNotices[0].channel, "admins");
    assert.equal(adminNotices[0].payload.masterProductId, draftId);
    assert.equal(adminNotices[0].payload.storeId, storeA.storeId);

    const queue = await request(app)
      .get("/api/v1/admin/master-products/drafts")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    const queued = queue.body.drafts.find((row: { id: number }) => row.id === draftId);
    assert.ok(queued, "the draft is in the review queue");
    assert.equal(queued.storeName, "متجر الكتالوج أ");
    assert.equal(queue.body.count, queue.body.drafts.length);

    const linked = await makeProduct(storeA.token, { masterProductId: draftId, name: "مربى" });
    assert.equal(linked.status, 409);
    assert.equal(linked.body.error.code, "MASTER_PRODUCT_NOT_APPROVED");

    const withoutReason = await request(app)
      .post(`/api/v1/admin/master-products/${draftId}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    assert.equal(withoutReason.status, 400, "a rejection must carry a reason");
    assert.equal(withoutReason.body.error.code, "VALIDATION_ERROR");

    clearTestNotifications();
    const rejected = await request(app)
      .post(`/api/v1/admin/master-products/${draftId}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "الصورة غير واضحة والباركود لا يخص المنتج" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.masterProduct.status, "rejected");
    assert.equal(rejected.body.notifiedStoreId, storeA.storeId);

    const rejectionNotices = getTestNotifications().filter(
      (notice) => notice.event === "store:master_product_rejected",
    );
    assert.equal(rejectionNotices.length, 1);
    assert.equal(rejectionNotices[0].targetId, storeA.storeId);
    assert.equal(rejectionNotices[0].payload.reason, "الصورة غير واضحة والباركود لا يخص المنتج");
    assert.equal(rejected.body.masterProduct.rejectionReason, "الصورة غير واضحة والباركود لا يخص المنتج");
    assert.ok(rejected.body.masterProduct.rejectedAt, "the time of the refusal is recorded");
    assert.ok(rejected.body.masterProduct.rejectedByUserId, "who refused it is recorded");
    assert.ok(
      rejectionNotices[0].body?.includes("الصورة غير واضحة والباركود لا يخص المنتج"),
      "the reason is in the message the store reads",
    );

    const afterReject = await request(app)
      .get("/api/v1/admin/master-products/drafts")
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(
      afterReject.body.drafts.some((row: { id: number }) => row.id === draftId),
      false,
      "a rejected draft leaves the queue",
    );

    const rescan = await request(app)
      .get(`/api/v1/store/catalog/barcode/${barcode}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(rescan.body.source, "master_catalog");
    assert.equal(rescan.body.canLink, false, "a rejected entry is never offered for a new link");

    // Approving later clears the refusal, so it stops reading as the entry's current state.
    const approvedAfterRejection = await request(app)
      .post(`/api/v1/admin/master-products/${draftId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    assert.equal(approvedAfterRejection.status, 200, JSON.stringify(approvedAfterRejection.body));
    assert.equal(approvedAfterRejection.body.masterProduct.rejectionReason, null);
    assert.equal(approvedAfterRejection.body.masterProduct.rejectedAt, null);
    assert.equal(approvedAfterRejection.body.masterProduct.rejectedByUserId, null);
  });

  await t.test("an edited draft carries its changes to the submitting store with the approval", async () => {
    const barcode = nextBarcode();
    const [draft] = await db
      .insert(masterProducts)
      .values({
        categoryId,
        barcode,
        nameAr: "مسحوق غسيل",
        unitType: "pack",
        source: "open_food_facts",
        status: "pending_review",
        submittedByStoreId: storeA.storeId,
      })
      .returning();

    clearTestNotifications();

    const edited = await request(app)
      .patch(`/api/v1/admin/master-products/${draft.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ nameAr: "مسحوق غسيل أوتوماتيك", brand: "Clean" });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.masterProduct.nameAr, "مسحوق غسيل أوتوماتيك");
    const changedFields = (edited.body.changes as Array<{ field: string }>).map((c) => c.field).sort();
    assert.deepEqual(changedFields, ["brand", "nameAr"]);

    const noChange = await request(app)
      .patch(`/api/v1/admin/master-products/${draft.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ nameAr: "مسحوق غسيل أوتوماتيك" });
    assert.equal(noChange.status, 200);
    assert.equal((noChange.body.changes as unknown[]).length, 0);

    const approved = await request(app)
      .post(`/api/v1/admin/master-products/${draft.id}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.masterProduct.status, "approved");
    assert.equal(approved.body.notifiedStoreId, storeA.storeId);
    assert.equal((approved.body.changes as unknown[]).length, 2);

    const storeNotices = getTestNotifications().filter(
      (notice) => notice.event === "store:master_product_approved",
    );
    assert.equal(storeNotices.length, 1);
    assert.equal(storeNotices[0].channel, "store");
    assert.equal(storeNotices[0].targetId, storeA.storeId);
    const noticeChanges = storeNotices[0].payload.changes as Array<{ field: string; from: string; to: string }>;
    assert.deepEqual(noticeChanges.map((c) => c.field).sort(), ["brand", "nameAr"]);
    assert.equal(noticeChanges.find((c) => c.field === "nameAr")!.to, "مسحوق غسيل أوتوماتيك");

    // A second approval must not repeat the notice.
    clearTestNotifications();
    const again = await request(app)
      .post(`/api/v1/admin/master-products/${draft.id}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    assert.equal(again.status, 200);
    assert.equal(again.body.notifiedStoreId, null);
    assert.equal(getTestNotifications().length, 0);
  });

  await t.test("a category mismatch warns the store without blocking the add", async () => {
    const entry = await makeMaster({ categoryId, nameAr: "صنف تصنيف مختلف" });

    const scan = await request(app)
      .get(`/api/v1/store/catalog/barcode/${entry.barcode}`)
      .set("Authorization", `Bearer ${storeOther.token}`);
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.source, "master_catalog");
    assert.equal(scan.body.canLink, true);
    assert.equal(scan.body.categoryWarning.code, "CATEGORY_MISMATCH");
    assert.equal(scan.body.categoryWarning.masterCategoryId, categoryId);
    assert.equal(scan.body.categoryWarning.storeCategoryId, otherCategoryId);

    const created = await makeProduct(storeOther.token, { masterProductId: entry.id, name: "صنف" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.product.masterProductId, entry.id);
    assert.equal(created.body.categoryWarning.code, "CATEGORY_MISMATCH");

    const sameCategory = await request(app)
      .get(`/api/v1/store/catalog/barcode/${entry.barcode}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(sameCategory.body.categoryWarning, null);
  });

  await t.test("an entry with a linked store cannot be deleted, and can once nothing links", async () => {
    const entry = await makeMaster({ nameAr: "صنف مرتبط" });
    const created = await makeProduct(storeA.token, { masterProductId: entry.id, name: "صنف مرتبط" });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const blocked = await request(app)
      .delete(`/api/v1/admin/master-products/${entry.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, "MASTER_PRODUCT_IN_USE");
    assert.equal(blocked.body.error.details.linkedProducts, 1);

    const editable = await request(app)
      .patch(`/api/v1/admin/master-products/${entry.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ nameAr: "صنف مرتبط معدل" });
    assert.equal(editable.status, 200, JSON.stringify(editable.body), "editing stays open while linked");

    // A store that archived the product is not selling it, so it does not hold the entry hostage.
    const archived = await request(app)
      .delete(`/api/v1/store/products/${created.body.product.id}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(archived.status, 200, JSON.stringify(archived.body));

    const allowed = await request(app)
      .delete(`/api/v1/admin/master-products/${entry.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.deleted, true);

    const [orphan] = await db
      .select()
      .from(products)
      .where(eq(products.id, created.body.product.id));
    assert.equal(orphan.masterProductId, null, "the archived product loses the link");
  });

  await t.test("merging moves the store links and the size links, then removes the duplicate", async () => {
    const survivor = await makeMaster({
      nameAr: "أرز",
      variants: [{ label: "1 كجم", unitType: "kg" }],
    });
    const duplicate = await makeMaster({
      nameAr: "أرز مصري",
      variants: [{ label: "1 كجم", unitType: "kg" }],
    });

    const [survivorMasterVariant] = await db
      .select()
      .from(masterProductVariants)
      .where(eq(masterProductVariants.masterProductId, survivor.id));
    const [duplicateMasterVariant] = await db
      .select()
      .from(masterProductVariants)
      .where(eq(masterProductVariants.masterProductId, duplicate.id));
    assert.ok(survivorMasterVariant && duplicateMasterVariant);

    const created = await makeProduct(storeA.token, {
      masterProductId: duplicate.id,
      name: "أرز مصري",
      unitType: "kg",
      variants: [
        {
          label: "1 كجم",
          unitType: "kg",
          pricePiasters: 3000,
          masterVariantId: duplicateMasterVariant.id,
        },
      ],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const productId = created.body.product.id as number;
    const storeVariantId = created.body.variants[0].id as number;

    const merged = await request(app)
      .post(`/api/v1/admin/master-products/${duplicate.id}/merge`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ intoMasterProductId: survivor.id });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.equal(merged.body.movedProducts, 1);
    assert.equal(merged.body.remappedVariants, 1);

    const [movedProduct] = await db.select().from(products).where(eq(products.id, productId));
    assert.equal(movedProduct.masterProductId, survivor.id);
    const [movedVariant] = await db
      .select()
      .from(productVariants)
      .where(eq(productVariants.id, storeVariantId));
    assert.equal(movedVariant.masterVariantId, survivorMasterVariant.id, "the size link follows the label");

    const [gone] = await db
      .select()
      .from(masterProducts)
      .where(eq(masterProducts.id, duplicate.id));
    assert.equal(gone, undefined, "the duplicate is removed");

    const intoSelf = await request(app)
      .post(`/api/v1/admin/master-products/${survivor.id}/merge`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ intoMasterProductId: survivor.id });
    assert.equal(intoSelf.status, 400);
    assert.equal(intoSelf.body.error.code, "MERGE_INTO_SELF");
  });

  await t.test("two stores carrying the same barcode replace each other with no link on either side", async () => {
    const barcode = nextBarcode();
    const first = await makeProduct(storeA.token, {
      name: "صنف بالباركود",
      barcode,
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 1000 }],
    });
    const second = await makeProduct(storeB.token, {
      name: "اسم مختلف تماما",
      barcode,
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 1000 }],
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(first.body.product.masterProductId, null);
    assert.equal(second.body.product.masterProductId, null);

    const cust = await loginCustomer(phone("012", 4), "عميل البديل");
    const addr = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ areaId: nabrohAreaId, label: "البيت", street: "شارع الجيش", lat: 31.189, lng: 31.301, isDefault: true });
    const added = await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId: first.body.variants[0].id, quantity: 1 });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addr.body.address.id, substitutionPreference: "refund" });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const stopId = checkout.body.stops[0].id as number;
    assert.equal(checkout.body.stops[0].storeId, storeA.storeId);

    const rejected = await request(app)
      .post(`/api/v1/store/stops/${stopId}/reject`)
      .set("Authorization", `Bearer ${storeA.token}`)
      .send({ reason: "خلص" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.replaced, true, "the barcode alone is enough to find the replacement");

    const detail = await request(app)
      .get(`/api/v1/orders/${checkout.body.order.id}`)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    const newStop = detail.body.stops.find((stop: { storeId: number }) => stop.storeId === storeB.storeId);
    assert.ok(newStop, "the second store took the stop over");
    assert.equal(newStop.status, "awaiting_store");
  });

  await t.test("an archived product is kept at twenty-nine days and removed at thirty", async () => {
    const entry = await makeMaster({ nameAr: "صنف ينتهي" });
    const created = await makeProduct(storeA.token, {
      masterProductId: entry.id,
      name: "صنف ينتهي",
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 1000 }],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const productId = created.body.product.id as number;
    const variantId = created.body.variants[0].id as number;

    // A cart line holding it, to prove the purge takes the cart with it.
    const cust = await loginCustomer(phone("015", 5), "عميل الانتهاء");
    const added = await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId, quantity: 1 });
    assert.equal(added.status, 200, JSON.stringify(added.body));

    const archived = await request(app)
      .delete(`/api/v1/store/products/${productId}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.ok(archived.body.archivedAt, "archiving starts the retention clock");

    const [stamped] = await db.select().from(products).where(eq(products.id, productId));
    assert.ok(stamped.archivedAt instanceof Date);

    const day = 24 * 60 * 60 * 1000;
    await db
      .update(products)
      .set({ archivedAt: new Date(Date.now() - 29 * day) })
      .where(eq(products.id, productId));

    const atTwentyNine = await purgeArchivedProducts();
    assert.equal(
      atTwentyNine.purged.some((row) => row.id === productId),
      false,
      "a product inside the window is untouched",
    );
    const [stillThere] = await db.select().from(products).where(eq(products.id, productId));
    assert.ok(stillThere, "still in the store's archived list at twenty-nine days");

    await db
      .update(products)
      .set({ archivedAt: new Date(Date.now() - 30 * day - 60_000) })
      .where(eq(products.id, productId));

    const atThirty = await purgeArchivedProducts();
    assert.equal(atThirty.retentionDays, 30);
    assert.ok(atThirty.purged.some((row) => row.id === productId), "gone at thirty days");

    const [removed] = await db.select().from(products).where(eq(products.id, productId));
    assert.equal(removed, undefined, "the product row is removed for good");
    const [variantGone] = await db
      .select()
      .from(productVariants)
      .where(eq(productVariants.id, variantId));
    assert.equal(variantGone, undefined, "its variants go with it");

    const cart = await request(app)
      .get("/api/v1/cart")
      .set("Authorization", `Bearer ${cust.accessToken}`);
    const lines = cart.body.cart.stores.flatMap(
      (group: { items: Array<{ variantId: number }> }) => group.items,
    );
    assert.equal(
      lines.some((line: { variantId: number }) => line.variantId === variantId),
      false,
      "the cart line is gone too",
    );
  });

  await t.test("purging an archived product frees the catalogue entry it was linked to", async () => {
    const entry = await makeMaster({ nameAr: "صنف يتحرر" });
    const created = await makeProduct(storeA.token, { masterProductId: entry.id, name: "صنف يتحرر" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const productId = created.body.product.id as number;

    // While the product is archived but not yet purged, the link is still there.
    await request(app)
      .delete(`/api/v1/store/products/${productId}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    const [linked] = await db.select().from(products).where(eq(products.id, productId));
    assert.equal(linked.masterProductId, entry.id, "archiving keeps the link until the purge");

    await db
      .update(products)
      .set({ archivedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
      .where(eq(products.id, productId));
    const purge = await purgeArchivedProducts();
    assert.ok(purge.purged.some((row) => row.id === productId));

    const freed = await request(app)
      .delete(`/api/v1/admin/master-products/${entry.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    assert.equal(freed.status, 200, JSON.stringify(freed.body));
    assert.equal(freed.body.deleted, true);
  });

  await t.test("an old order line still reads correctly after its product is purged", async () => {
    const product = await makeProduct(storeA.token, {
      name: "صنف في طلب قديم",
      variants: [{ label: "قطعة", unitType: "piece", pricePiasters: 2500 }],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    const productId = product.body.product.id as number;
    const variantId = product.body.variants[0].id as number;

    const cust = await loginCustomer(phone("012", 6), "عميل الطلب القديم");
    const addr = await request(app)
      .post("/api/v1/customer/addresses")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ areaId: nabrohAreaId, label: "البيت", street: "شارع الجيش", lat: 31.189, lng: 31.301, isDefault: true });
    const added = await request(app)
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ variantId, quantity: 2 });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const checkout = await request(app)
      .post("/api/v1/orders/checkout")
      .set("Authorization", `Bearer ${cust.accessToken}`)
      .send({ addressId: addr.body.address.id, substitutionPreference: "refund" });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const orderId = checkout.body.order.id as number;
    const stopId = checkout.body.stops[0].id as number;

    const [before] = await db.select().from(orderItems).where(eq(orderItems.orderStopId, stopId));
    assert.equal(before.productId, productId);

    await request(app)
      .delete(`/api/v1/store/products/${productId}`)
      .set("Authorization", `Bearer ${storeA.token}`);
    await db
      .update(products)
      .set({ archivedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
      .where(eq(products.id, productId));
    const purge = await purgeArchivedProducts();
    assert.ok(purge.purged.some((row) => row.id === productId));

    const [after] = await db.select().from(orderItems).where(eq(orderItems.orderStopId, stopId));
    assert.equal(after.productId, null, "the link is released, not the line");
    assert.equal(after.variantId, null);
    assert.equal(after.productNameSnapshot, "صنف في طلب قديم");
    assert.equal(after.unitPricePiasters, 2500);
    assert.equal(after.totalPricePiasters, 5000);
    assert.equal(after.quantity, 2);
    assert.equal(after.commissionRateBpsSnapshot, before.commissionRateBpsSnapshot);

    const detail = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const stop = detail.body.stops.find((row: { id: number }) => row.id === stopId);
    assert.equal(stop.subtotalPiasters, 5000, "the bill the customer sees does not move");
  });
});

test("Customer order tracking: display status, timeline, driver name only and last position", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}13`.slice(0, 11), "عميل التتبع");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);
  const addRes = await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  assert.equal(addRes.status, 200, JSON.stringify(addRes.body));

  const co = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;
  const stopId = co.body.stops[0].id as number;

  const trackingUrl = `/api/v1/orders/${orderId}/tracking`;

  await t.test("1. An order still waiting for its stores has an empty timeline", async () => {
    const res = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body.order).sort(), [
      "displayStatus",
      "estimatedDeliveryAt",
      "id",
      "orderNumber",
    ]);
    assert.equal(res.body.order.id, orderId);
    assert.equal(res.body.order.displayStatus, "awaiting_stores");
    assert.ok(res.body.order.estimatedDeliveryAt, "the stored estimate is returned");
    assert.deepEqual(res.body.timeline, []);
    assert.equal(res.body.driver, null);
  });

  await t.test("2. Another customer, a store and a driver get nothing", async () => {
    const other = await loginCustomer(`015${suffix}13`.slice(0, 11), "عميل تاني");
    const asOther = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${other.accessToken}`);
    assert.equal(asOther.status, 404);

    const asStore = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(asStore.status, 403);

    const asDriver = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(asDriver.status, 403);
  });

  await t.test("3. The timeline starts at the status after the stores answered", async () => {
    const accept = await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    assert.equal(accept.status, 200, JSON.stringify(accept.body));

    const res = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.order.displayStatus, "preparing_order");
    assert.deepEqual(
      res.body.timeline.map((row: { displayStatus: string }) => row.displayStatus),
      ["preparing_order"],
    );
    assert.deepEqual(Object.keys(res.body.timeline[0]).sort(), ["at", "displayStatus"]);
  });

  await t.test("4. The driver is a name, with his last reported position", async () => {
    const assign = await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    assert.equal(assign.status, 200, JSON.stringify(assign.body));

    const located = await request(app)
      .post("/api/v1/driver/location")
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.1902, lng: 31.3007 });
    assert.equal(located.status, 200, JSON.stringify(located.body));

    const res = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    assert.deepEqual(Object.keys(res.body.driver).sort(), ["lastPosition", "name"]);
    assert.equal(res.body.driver.name, "سائق أول");
    assert.equal(res.body.driver.lastPosition.lat, 31.1902);
    assert.equal(res.body.driver.lastPosition.lng, 31.3007);
    assert.ok(res.body.driver.lastPosition.updatedAt, "the position carries its own timestamp");

    // The driver taking the order is still "preparing_order" to the customer: one entry, not two.
    assert.deepEqual(
      res.body.timeline.map((row: { displayStatus: string }) => row.displayStatus),
      ["preparing_order"],
    );
  });

  await t.test("5. Delivery closes the timeline in order, with no awaiting_stores entry", async () => {
    const arrive = await request(app)
      .post(`/api/v1/driver/stops/${stopId}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.189, lng: 31.301 });
    assert.equal(arrive.status, 200, JSON.stringify(arrive.body));

    const pickup = await request(app)
      .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrive.body.pickupCode });
    assert.equal(pickup.status, 200, JSON.stringify(pickup.body));

    const deliver = await request(app)
      .post(`/api/v1/driver/orders/${orderId}/deliver`)
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(deliver.status, 200, JSON.stringify(deliver.body));

    const res = await request(app)
      .get(trackingUrl)
      .set("Authorization", `Bearer ${cust.accessToken}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.order.displayStatus, "delivered");
    assert.deepEqual(
      res.body.timeline.map((row: { displayStatus: string }) => row.displayStatus),
      ["preparing_order", "out_for_delivery", "delivered"],
    );
    const timeline = res.body.timeline as Array<{ displayStatus: string; at: string }>;
    for (const row of timeline) {
      assert.deepEqual(Object.keys(row).sort(), ["at", "displayStatus"]);
      assert.ok(row.at, "every entry carries its timestamp");
      assert.notEqual(row.displayStatus, "awaiting_stores");
    }
    const stamps = timeline.map((row) => new Date(row.at).getTime());
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), "oldest first");
  });

  await t.test("6. The order room opens only to the people the order belongs to", async () => {
    const [storeMember] = await db
      .select({ userId: storeUsers.userId })
      .from(storeUsers)
      .where(eq(storeUsers.storeId, bakeryStoreId))
      .limit(1);
    const [otherStoreMember] = await db
      .select({ userId: storeUsers.userId })
      .from(storeUsers)
      .where(eq(storeUsers.storeId, supermarketStoreId))
      .limit(1);
    const [adminUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, USER_ROLES.ADMIN))
      .limit(1);
    const [otherCompany] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.companyName, "Fixture Rival"))
      .limit(1);

    const other = await loginCustomer(`015${suffix}14`.slice(0, 11), "عميل تالت");

    assert.equal(await userCanAccessOrder(cust.user.id, USER_ROLES.CUSTOMER, orderId), true);
    assert.equal(await userCanAccessOrder(other.user.id, USER_ROLES.CUSTOMER, orderId), false);
    assert.equal(await userCanAccessOrder(driver1Id, USER_ROLES.DRIVER, orderId), true);
    assert.equal(await userCanAccessOrder(driver3Id, USER_ROLES.DRIVER, orderId), false);
    assert.equal(await userCanAccessOrder(storeMember.userId, USER_ROLES.STORE_USER, orderId), true);
    assert.equal(
      await userCanAccessOrder(otherStoreMember.userId, USER_ROLES.STORE_USER, orderId),
      false,
    );
    assert.equal(await userCanAccessOrder(fixtureCompanyId, USER_ROLES.SHIPPING_COMPANY, orderId), true);
    assert.equal(
      await userCanAccessOrder(otherCompany.id, USER_ROLES.SHIPPING_COMPANY, orderId),
      false,
    );
    assert.equal(await userCanAccessOrder(adminUser.id, USER_ROLES.ADMIN, orderId), true);
    assert.equal(await userCanAccessOrder(cust.user.id, USER_ROLES.CUSTOMER, 99999999), false);
  });
});

test("Notifications: every customer push is kept, paged newest first and marked read", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}51`.slice(0, 11), "عميل التنبيهات");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  await request(app).delete("/api/v1/cart").set("Authorization", `Bearer ${cust.accessToken}`);
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });

  const co = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;
  const stopId = co.body.stops[0].id as number;

  // Two pushes reach this customer on the way: the order was accepted, then delivered.
  await request(app)
    .post(`/api/v1/store/stops/${stopId}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  await request(app)
    .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
    .set("Authorization", `Bearer ${fixtureCompanyToken}`)
    .send({ driverId: driver1Id });
  const arrive = await request(app)
    .post(`/api/v1/driver/stops/${stopId}/arrive`)
    .set("Authorization", `Bearer ${driver1Token}`)
    .send({ lat: 31.189, lng: 31.301 });
  await request(app)
    .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: arrive.body.pickupCode });
  await request(app)
    .post(`/api/v1/driver/orders/${orderId}/deliver`)
    .set("Authorization", `Bearer ${driver1Token}`);

  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  await t.test("1. the pushes are in the list, newest first, with the text that was sent", async () => {
    const res = await request(app).get("/api/v1/notifications").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const items = res.body.notifications as Array<{
      id: number;
      type: string;
      body: string;
      createdAt: string;
      readAt: string | null;
    }>;
    assert.ok(items.length >= 2, JSON.stringify(items));
    assert.ok(items.some((item) => item.type === "order:status_changed"));
    assert.ok(items.some((item) => item.type === "order:delivered"));
    const delivered = items.find((item) => item.type === "order:delivered")!;
    assert.ok(delivered.body.includes(co.body.order.orderNumber), "the text names the order");
    assert.equal(delivered.readAt, null);
    assert.deepEqual(Object.keys(delivered).sort(), ["body", "createdAt", "id", "readAt", "type"]);
    const ids = items.map((item) => item.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a), "newest first");
    assert.ok(res.body.unreadCount >= 2);
  });

  await t.test("2. the cursor pages by id without repeating or skipping", async () => {
    const first = await request(app).get("/api/v1/notifications?limit=1").set(auth);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.notifications.length, 1);
    const firstId = first.body.notifications[0].id as number;
    assert.equal(first.body.nextCursor, firstId);

    const second = await request(app)
      .get(`/api/v1/notifications?limit=1&cursor=${first.body.nextCursor}`)
      .set(auth);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.notifications.length, 1);
    assert.ok(second.body.notifications[0].id < firstId);

    const all = await request(app).get("/api/v1/notifications?limit=50").set(auth);
    assert.equal(all.body.nextCursor, null, "a short page has nothing after it");
  });

  await t.test("3. only the owner can mark one read, and reading twice keeps the first stamp", async () => {
    const list = await request(app).get("/api/v1/notifications?limit=1").set(auth);
    const target = list.body.notifications[0] as { id: number };

    const other = await loginCustomer(`015${suffix}51`.slice(0, 11), "عميل تاني");
    const asOther = await request(app)
      .post(`/api/v1/notifications/${target.id}/read`)
      .set("Authorization", `Bearer ${other.accessToken}`);
    assert.equal(asOther.status, 404);

    const read = await request(app).post(`/api/v1/notifications/${target.id}/read`).set(auth);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.ok(read.body.notification.readAt);

    const again = await request(app).post(`/api/v1/notifications/${target.id}/read`).set(auth);
    assert.equal(again.status, 200);
    assert.equal(again.body.notification.readAt, read.body.notification.readAt);

    const missing = await request(app).post("/api/v1/notifications/99999999/read").set(auth);
    assert.equal(missing.status, 404);
  });

  await t.test("4. mark-all-read clears the badge", async () => {
    const res = await request(app).post("/api/v1/notifications/read-all").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.updated >= 1);

    const after = await request(app).get("/api/v1/notifications").set(auth);
    assert.equal(after.body.unreadCount, 0);
    assert.ok(
      (after.body.notifications as Array<{ readAt: string | null }>).every((n) => n.readAt !== null),
    );
  });

  await t.test("5. another person's notifications stay out of this list", async () => {
    const res = await request(app).get("/api/v1/notifications?limit=50").set(auth);
    const types = (res.body.notifications as Array<{ type: string }>).map((n) => n.type);
    // The driver was told about this same order; that push is his, not the customer's.
    assert.equal(types.includes("driver:assigned_order"), false);
    assert.equal(types.includes("store:new_stop"), false);
  });
});

test("The customer app is handed no platform internals on cart, checkout, list, detail, tracking or cancel", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`015${suffix}61`.slice(0, 11), "عميل الحقول");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const fillCart = async () => {
    await request(app).delete("/api/v1/cart").set(auth);
    const add = await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: bakeryVariantId, quantity: 2 });
    assert.equal(add.status, 200, JSON.stringify(add.body));
  };

  await fillCart();

  await t.test("1. the cart keeps what the customer pays and drops the platform's cut", async () => {
    const res = await request(app).get("/api/v1/cart").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assertNoInternalFields(res.body, "GET /cart");
    const cart = res.body.cart;
    assert.ok(cart.cartId);
    assert.equal(cart.stopsCount, 1);
    assert.ok(cart.subtotalPiasters > 0);
    assert.ok(cart.totalCustomerDuePiasters > 0);
    assert.ok(cart.deliveryFeeBreakdown.totalDeliveryFeePiasters >= 0);
    assert.equal(cart.stores[0].storeName.length > 0, true);
    assert.equal(cart.stores[0].items[0].quantity, 2);
    assert.ok(cart.stores[0].items[0].totalPricePiasters > 0);
  });

  const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;
  const stopId = co.body.stops[0].id as number;

  await t.test("2. checkout answers with the order the customer placed", async () => {
    assertNoInternalFields(co.body, "POST /orders/checkout");
    assertNoRawOrderStatus(co.body.order, "POST /orders/checkout");
    assert.equal(co.body.order.id, orderId);
    assert.ok(co.body.order.orderNumber);
    assert.equal(co.body.order.displayStatus, "awaiting_stores");
    assert.ok(co.body.order.totalCustomerDuePiasters > 0);
    assert.ok(co.body.order.estimatedDeliveryAt);
    assert.equal(co.body.order.addressSnapshot.street, "نبروه");
    assert.equal(co.body.stops[0].id, stopId);
    assert.ok(co.body.stops[0].stopCode);
    assert.ok(co.body.stops[0].subtotalPiasters > 0);
  });

  await t.test("3. the order list carries no platform numbers", async () => {
    const res = await request(app).get("/api/v1/orders").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assertNoInternalFields(res.body, "GET /orders");
    const mine = res.body.orders.find((o: { id: number }) => o.id === orderId);
    assert.ok(mine);
    assertNoRawOrderStatus(mine, "GET /orders");
    assert.equal(mine.displayStatus, "awaiting_stores");
  });

  await t.test("4. the detail keeps the decision, the address and the prices, and nothing else", async () => {
    const res = await request(app).get(`/api/v1/orders/${orderId}`).set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assertNoInternalFields(res.body, "GET /orders/:id");
    assertNoRawOrderStatus(res.body.order, "GET /orders/:id");
    assert.equal(res.body.order.canSelfCancel, true);
    assert.equal(res.body.order.addressSnapshot.street, "نبروه");
    assert.ok(Array.isArray(res.body.pendingItemDecisions));
    assert.equal(res.body.stops[0].canCancel, true);
    assert.equal(res.body.stops[0].storeName.length > 0, true);
    assert.equal(res.body.stops[0].items.length, 1);
    assert.equal(res.body.stops[0].items[0].quantity, 2);
    assert.ok(res.body.stops[0].items[0].totalPricePiasters > 0);
    assert.equal(typeof res.body.stops[0].items[0].productNameSnapshot, "string");
  });

  await t.test("5. tracking stays clean", async () => {
    const res = await request(app).get(`/api/v1/orders/${orderId}/tracking`).set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assertNoInternalFields(res.body, "GET /orders/:id/tracking");
  });

  await t.test("6. cancelling answers with the same customer view", async () => {
    const stopCancel = await request(app).post(`/api/v1/orders/${orderId}/stops/${stopId}/cancel`).set(auth);
    assert.equal(stopCancel.status, 200, JSON.stringify(stopCancel.body));
    assertNoInternalFields(stopCancel.body, "POST /orders/:id/stops/:stopId/cancel");
    assertNoRawOrderStatus(stopCancel.body.order, "POST /orders/:id/stops/:stopId/cancel");

    await fillCart();
    const second = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const cancel = await request(app)
      .post(`/api/v1/orders/${second.body.order.id}/cancel`)
      .set(auth)
      .send({ reason: "غيّرت رأيي" });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assertNoInternalFields(cancel.body, "POST /orders/:id/cancel");
    assertNoRawOrderStatus(cancel.body.order, "POST /orders/:id/cancel");
    assert.equal(cancel.body.order.displayStatus, "cancelled");
  });
});

test("Customer complaints: the customer follows the issue and reads the admin's answer", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}71`.slice(0, 11), "عميل الشكاوى");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  await request(app).delete("/api/v1/cart").set(auth);
  await request(app)
    .post("/api/v1/cart/items")
    .set(auth)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;

  const created = await request(app)
    .post(`/api/v1/orders/${orderId}/issues`)
    .set(auth)
    .send({ issueType: "missing_item", description: "ناقص كيس العيش" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const issueId = created.body.issue.id as number;

  await t.test("1. a new complaint starts open, with no answer and nothing internal in it", async () => {
    const issue = created.body.issue as Record<string, unknown>;
    assert.equal(issue.status, "open");
    assert.equal(issue.adminReply, null);
    assert.equal(issue.repliedAt, null);
    assert.equal(issue.orderNumber, co.body.order.orderNumber);
    assert.deepEqual(Object.keys(issue).sort(), [
      "adminReply",
      "createdAt",
      "description",
      "id",
      "issueType",
      "orderId",
      "orderNumber",
      "orderStopId",
      "photoUrl",
      "repliedAt",
      "status",
      "updatedAt",
    ]);
  });

  await t.test("2. the customer sees it on the order and in his own list", async () => {
    const onOrder = await request(app).get(`/api/v1/orders/${orderId}/issues`).set(auth);
    assert.equal(onOrder.status, 200, JSON.stringify(onOrder.body));
    assert.equal(onOrder.body.issues.length, 1);
    assert.equal(onOrder.body.issues[0].id, issueId);

    const mine = await request(app).get("/api/v1/customer/issues").set(auth);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.ok(mine.body.issues.some((row: { id: number }) => row.id === issueId));
  });

  await t.test("3. another customer reaches neither the order nor the issue", async () => {
    const other = await loginCustomer(`015${suffix}71`.slice(0, 11), "عميل تاني");
    const otherAuth = { Authorization: `Bearer ${other.accessToken}` };

    const onOrder = await request(app).get(`/api/v1/orders/${orderId}/issues`).set(otherAuth);
    assert.equal(onOrder.status, 404);

    const mine = await request(app).get("/api/v1/customer/issues").set(otherAuth);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.issues, []);
  });

  await t.test("4. the admin moves the status, and the reply carries its own date", async () => {
    const moved = await request(app)
      .patch(`/api/v1/admin/issues/${issueId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "under_review" });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.issue.status, "under_review");
    assert.equal(moved.body.issue.repliedAt, null, "a status change is not an answer");

    const answered = await request(app)
      .patch(`/api/v1/admin/issues/${issueId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "resolved", adminReply: "تم تعويضك بكوبون على الطلب القادم" });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.issue.status, "resolved");
    assert.ok(answered.body.issue.repliedAt);

    const seen = await request(app).get(`/api/v1/orders/${orderId}/issues`).set(auth);
    const row = seen.body.issues.find((i: { id: number }) => i.id === issueId);
    assert.equal(row.status, "resolved");
    assert.equal(row.adminReply, "تم تعويضك بكوبون على الطلب القادم");
    assert.ok(row.repliedAt);
  });

  await t.test("5. clearing the reply clears its date, and a customer cannot answer", async () => {
    const cleared = await request(app)
      .patch(`/api/v1/admin/issues/${issueId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "rejected", adminReply: "" });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.issue.adminReply, null);
    assert.equal(cleared.body.issue.repliedAt, null);

    const asCustomer = await request(app)
      .patch(`/api/v1/admin/issues/${issueId}`)
      .set(auth)
      .send({ status: "resolved" });
    assert.equal(asCustomer.status, 403);

    const badStatus = await request(app)
      .patch(`/api/v1/admin/issues/${issueId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "closed" });
    assert.equal(badStatus.status, 400);
  });
});

test("Customer profile: name, a phone change in two steps, and closing the account", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const phone = `012${suffix}81`.slice(0, 11);
  const cust = await loginCustomer(phone, "الاسم الأول");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  await t.test("1. the profile is his own, with his order count", async () => {
    const res = await request(app).get("/api/v1/customer/me").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.customer.id, cust.user.id);
    assert.equal(res.body.customer.name, "الاسم الأول");
    assert.equal(res.body.customer.phone, phone);
    assert.equal(res.body.customer.ordersCount, 0);
    assert.equal(res.body.customer.unpaidDebtPiasters, 0);
    assert.ok(res.body.customer.createdAt);
  });

  await t.test("2. the name can be changed, and a one-letter name is refused", async () => {
    const patched = await request(app)
      .patch("/api/v1/customer/me")
      .set(auth)
      .send({ name: "اسم تاني" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.customer.name, "اسم تاني");

    const short = await request(app).patch("/api/v1/customer/me").set(auth).send({ name: "x" });
    assert.equal(short.status, 400);
  });

  await t.test("3. a login no longer renames the account", async () => {
    const again = await loginCustomer(phone, "اسم من تطبيق قديم");
    assert.equal(again.user.name, "اسم تاني");
  });

  const newPhone = `015${suffix}81`.slice(0, 11);

  await t.test("4. the phone moves only when the new number answers the code", async () => {
    const requested = await request(app)
      .post("/api/v1/customer/me/phone/request")
      .set(auth)
      .send({ phone: newPhone });
    assert.equal(requested.status, 200, JSON.stringify(requested.body));

    const stillOld = await request(app).get("/api/v1/customer/me").set(auth);
    assert.equal(
      stillOld.body.customer.phone,
      phone,
      "the old number stays until the code is verified",
    );

    const wrong = await request(app)
      .post("/api/v1/customer/me/phone/verify")
      .set(auth)
      .send({ phone: newPhone, code: "000000" });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error.code, "INVALID_OTP");

    const code = getTestOtpForPhone(newPhone);
    assert.ok(code, "the code is sent to the new number");
    const verified = await request(app)
      .post("/api/v1/customer/me/phone/verify")
      .set(auth)
      .send({ phone: newPhone, code });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.customer.phone, newPhone);

    // The new number is the account now: signing in with it lands on the same customer.
    const relogin = await loginCustomer(newPhone);
    assert.equal(relogin.user.id, cust.user.id);
  });

  await t.test("5. a number already in use, or the same number, is refused", async () => {
    const same = await request(app)
      .post("/api/v1/customer/me/phone/request")
      .set(auth)
      .send({ phone: newPhone });
    assert.equal(same.status, 400);
    assert.equal(same.body.error.code, "PHONE_UNCHANGED");

    const other = await loginCustomer(`015${suffix}82`.slice(0, 11), "عميل تالت");
    const taken = await request(app)
      .post("/api/v1/customer/me/phone/request")
      .set(auth)
      .send({ phone: other.user.phone });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error.code, "PHONE_TAKEN");
  });

  await t.test("6. closing the account revokes the session and refuses the login", async () => {
    const closed = await request(app).delete("/api/v1/customer/me").set(auth);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));

    const afterClose = await request(app).get("/api/v1/customer/me").set(auth);
    assert.equal(afterClose.status, 401, "the token it was closed with is dead");

    await request(app).post("/api/v1/auth/customer/send-otp").send({ phone: newPhone });
    const code = getTestOtpForPhone(newPhone);
    assert.ok(code);
    const login = await request(app)
      .post("/api/v1/auth/customer/verify-otp")
      .send({ phone: newPhone, code });
    assert.equal(login.status, 403);
    assert.equal(login.body.error.code, "ACCOUNT_INACTIVE");

    const [row] = await db.select().from(users).where(eq(users.id, cust.user.id));
    assert.equal(row.isActive, false, "the row is kept, not deleted");
    assert.equal(row.phone, newPhone, "and it still carries the number the orders were made under");
  });
});

test("Order list: cursor paging and a status filter in the customer's own words", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}91`.slice(0, 11), "عميل القائمة");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set(auth)
    .send({
      areaId: nabrohAreaId,
      label: "البيت",
      street: "نبروه",
      lat: 31.189,
      lng: 31.301,
      isDefault: true,
    });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  const placeOrder = async () => {
    await request(app).delete("/api/v1/cart").set(auth);
    await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    return co.body.order.id as number;
  };

  const first = await placeOrder();
  const second = await placeOrder();
  const third = await placeOrder();

  await request(app)
    .post(`/api/v1/orders/${second}/cancel`)
    .set(auth)
    .send({ reason: "غيّرت رأيي" });

  await t.test("1. the first page is newest first and says where the next one starts", async () => {
    const res = await request(app).get("/api/v1/orders?limit=2").set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(
      res.body.orders.map((o: { id: number }) => o.id),
      [third, second],
    );
    assert.equal(res.body.nextCursor, second);
    for (const order of res.body.orders as Array<Record<string, unknown>>) {
      assert.ok(order.displayStatus);
      assert.equal("status" in order, false, "the raw parent status stays internal");
    }
  });

  await t.test("2. the cursor returns the rest and then stops", async () => {
    const page2 = await request(app).get(`/api/v1/orders?limit=2&cursor=${second}`).set(auth);
    assert.equal(page2.status, 200, JSON.stringify(page2.body));
    assert.deepEqual(
      page2.body.orders.map((o: { id: number }) => o.id),
      [first],
    );
    assert.equal(page2.body.nextCursor, null);

    const past = await request(app).get(`/api/v1/orders?limit=2&cursor=${first}`).set(auth);
    assert.deepEqual(past.body.orders, []);
    assert.equal(past.body.nextCursor, null);
  });

  await t.test("3. the filter speaks the customer's statuses", async () => {
    const cancelled = await request(app).get("/api/v1/orders?status=cancelled").set(auth);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.deepEqual(
      cancelled.body.orders.map((o: { id: number }) => o.id),
      [second],
    );

    const waiting = await request(app).get("/api/v1/orders?status=awaiting_stores").set(auth);
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.deepEqual(
      waiting.body.orders
        .map((o: { id: number }) => o.id)
        .sort((a: number, b: number) => a - b),
      [first, third],
    );

    const delivered = await request(app).get("/api/v1/orders?status=delivered").set(auth);
    assert.deepEqual(delivered.body.orders, []);
  });

  await t.test("4. an internal or unknown status is refused, and the page size is bounded", async () => {
    const internal = await request(app).get("/api/v1/orders?status=in_pickup").set(auth);
    assert.equal(internal.status, 400);

    const tooBig = await request(app).get("/api/v1/orders?limit=500").set(auth);
    assert.equal(tooBig.status, 400);

    const badCursor = await request(app).get("/api/v1/orders?cursor=abc").set(auth);
    assert.equal(badCursor.status, 400);
  });
});

test("Rating an order once: a repeat corrects the row instead of adding one", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}71`.slice(0, 11), "عميل التقييم");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const addrRes = await request(app).post("/api/v1/customer/addresses").set(auth).send({
    areaId: nabrohAreaId,
    label: "البيت",
    street: "نبروه",
    lat: 31.189,
    lng: 31.301,
    isDefault: true,
  });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  await request(app)
    .post("/api/v1/cart/items")
    .set(auth)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;
  const stopId = co.body.stops[0].id as number;

  await request(app)
    .post(`/api/v1/store/stops/${stopId}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  await request(app)
    .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
    .set("Authorization", `Bearer ${fixtureCompanyToken}`)
    .send({ driverId: driver1Id });
  const arrive = await request(app)
    .post(`/api/v1/driver/stops/${stopId}/arrive`)
    .set("Authorization", `Bearer ${driver1Token}`)
    .send({ lat: 31.189, lng: 31.301 });
  await request(app)
    .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: arrive.body.pickupCode });
  const deliver = await request(app)
    .post(`/api/v1/driver/orders/${orderId}/deliver`)
    .set("Authorization", `Bearer ${driver1Token}`);
  assert.equal(deliver.status, 200, JSON.stringify(deliver.body));

  const storeRatingsOf = () =>
    db
      .select()
      .from(orderRatings)
      .where(
        and(eq(orderRatings.storeId, bakeryStoreId), eq(orderRatings.targetType, "store")),
      );

  /** What the store average has to be, worked out from the rows that exist. */
  const storeAverageFromRows = async () => {
    const rows = await storeRatingsOf();
    const total = rows.reduce((sum, row) => sum + row.rating, 0);
    return { count: rows.length, avg: Number((total / rows.length).toFixed(2)) };
  };

  await t.test("1. the first rating is stored and moves the store average", async () => {
    const res = await request(app)
      .post(`/api/v1/orders/${orderId}/rate`)
      .set(auth)
      .send({
        driverRating: 5,
        driverComment: "سريع",
        storeRatings: [{ orderStopId: stopId, rating: 5, comment: "خبز طازج" }],
      });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.updated, false);
    assert.equal(res.body.message, "Rating submitted");

    const rows = await db
      .select()
      .from(orderRatings)
      .where(eq(orderRatings.parentOrderId, orderId));
    assert.equal(rows.filter((row) => row.targetType === "store").length, 1);
    assert.equal(rows.filter((row) => row.targetType === "driver").length, 1);

    const expected = await storeAverageFromRows();
    const [store] = await db.select().from(stores).where(eq(stores.id, bakeryStoreId));
    assert.equal(store.ratingCount, expected.count);
    assert.equal(store.ratingAvg, expected.avg);
  });

  await t.test("2. rating the same order again corrects the row and the average", async () => {
    const before = await storeAverageFromRows();

    const res = await request(app)
      .post(`/api/v1/orders/${orderId}/rate`)
      .set(auth)
      .send({
        driverRating: 2,
        driverComment: "اتأخر",
        storeRatings: [{ orderStopId: stopId, rating: 1, comment: "كان بارد" }],
      });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.updated, true);
    assert.equal(res.body.message, "Rating updated");

    const rows = await db
      .select()
      .from(orderRatings)
      .where(eq(orderRatings.parentOrderId, orderId));
    assert.equal(rows.length, 2, "one store row and one driver row, no second row for either");

    const storeRow = rows.find((row) => row.targetType === "store")!;
    assert.equal(storeRow.rating, 1);
    assert.equal(storeRow.comment, "كان بارد");
    const driverRow = rows.find((row) => row.targetType === "driver")!;
    assert.equal(driverRow.rating, 2);
    assert.equal(driverRow.comment, "اتأخر");

    const expected = await storeAverageFromRows();
    const [store] = await db.select().from(stores).where(eq(stores.id, bakeryStoreId));
    assert.equal(store.ratingCount, before.count, "the count did not move again");
    assert.equal(store.ratingCount, expected.count);
    assert.equal(store.ratingAvg, expected.avg);
    // The rating it replaced is gone from the average: the row is 1, not (5 + 1) / 2.
    const onlyStoreRating = (await storeRatingsOf()).find((row) => row.parentOrderId === orderId)!;
    assert.equal(onlyStoreRating.rating, 1);
  });

  await t.test("3. another order from the same customer rates the same store again", async () => {
    await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const second = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const secondOrderId = second.body.order.id as number;
    const secondStopId = second.body.stops[0].id as number;

    await request(app)
      .post(`/api/v1/store/stops/${secondStopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    await request(app)
      .post(`/api/v1/shipping-company/orders/${secondOrderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    const arrive2 = await request(app)
      .post(`/api/v1/driver/stops/${secondStopId}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.189, lng: 31.301 });
    await request(app)
      .post(`/api/v1/store/stops/${secondStopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrive2.body.pickupCode });
    await request(app)
      .post(`/api/v1/driver/orders/${secondOrderId}/deliver`)
      .set("Authorization", `Bearer ${driver1Token}`);

    const res = await request(app)
      .post(`/api/v1/orders/${secondOrderId}/rate`)
      .set(auth)
      .send({ storeRatings: [{ orderStopId: secondStopId, rating: 4 }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    const expected = await storeAverageFromRows();
    const [store] = await db.select().from(stores).where(eq(stores.id, bakeryStoreId));
    assert.equal(store.ratingCount, expected.count, "a new order is a new rating");
    assert.equal(store.ratingAvg, expected.avg);
  });
});

test("Checkout retry: one key, one order", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}72`.slice(0, 11), "عميل التكرار");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const addrRes = await request(app).post("/api/v1/customer/addresses").set(auth).send({
    areaId: nabrohAreaId,
    label: "البيت",
    street: "نبروه",
    lat: 31.189,
    lng: 31.301,
    isDefault: true,
  });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  const addItem = async (quantity = 1) => {
    const res = await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: bakeryVariantId, quantity });
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  };

  const orderCount = async () => {
    const rows = await db
      .select({ id: parentOrders.id })
      .from(parentOrders)
      .where(eq(parentOrders.customerId, cust.user.id));
    return rows.length;
  };

  const keyA = `retry-${suffix}-a`;
  const keyB = `retry-${suffix}-b`;
  let firstOrderId = 0;

  await t.test("1. the same key twice answers with the order the first call created", async () => {
    await addItem();
    const first = await request(app)
      .post("/api/v1/orders/checkout")
      .set(auth)
      .send({ addressId, idempotencyKey: keyA });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.replayed, false);
    firstOrderId = first.body.order.id as number;

    const again = await request(app)
      .post("/api/v1/orders/checkout")
      .set(auth)
      .send({ addressId, idempotencyKey: keyA });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.order.id, firstOrderId);
    assert.equal(again.body.order.orderNumber, first.body.order.orderNumber);
    assert.deepEqual(again.body.stops, first.body.stops);

    assert.equal(await orderCount(), 1, "the retry created no second order");
    const [row] = await db.select().from(parentOrders).where(eq(parentOrders.id, firstOrderId));
    assert.equal(row.idempotencyKey, keyA);
    assert.ok(row.idempotencyPayload);
    assert.equal(row.idempotencyPayload?.addressId, addressId);
    assert.equal(row.idempotencyPayload?.items.length, 1);
    assert.equal(row.idempotencyPayload?.items[0].variantId, bakeryVariantId);
    assert.equal(row.idempotencyPayload?.items[0].quantity, 1);
  });

  await t.test("2. a second key is a second order", async () => {
    await addItem();
    const res = await request(app)
      .post("/api/v1/orders/checkout")
      .set(auth)
      .send({ addressId, idempotencyKey: keyB });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.replayed, false);
    assert.notEqual(res.body.order.id, firstOrderId);
    assert.equal(await orderCount(), 2);
  });

  await t.test("3. the same key with a different cart is refused", async () => {
    await addItem(3);
    const res = await request(app)
      .post("/api/v1/orders/checkout")
      .set(auth)
      .send({ addressId, idempotencyKey: keyA });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "IDEMPOTENCY_KEY_REUSED");

    assert.equal(await orderCount(), 2, "the refused call created nothing");

    // The cart it arrived with is still there, so the customer loses nothing by the refusal.
    const cart = await request(app).get("/api/v1/cart").set(auth);
    assert.equal(cart.status, 200, JSON.stringify(cart.body));
    const lines = cart.body.cart.stores.flatMap(
      (group: { items: Array<{ quantity: number }> }) => group.items,
    );
    assert.equal(lines.length, 1);
    assert.equal(lines[0].quantity, 3);
    await request(app).delete("/api/v1/cart").set(auth);
  });

  await t.test("4. without a key nothing changes", async () => {
    await addItem();
    const first = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.replayed, false);
    assert.equal(await orderCount(), 3);

    // Today's behaviour on an empty cart is the same error it always was.
    const empty = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
    assert.equal(empty.body.error.code, "EMPTY_CART");

    const [row] = await db
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, first.body.order.id as number));
    assert.equal(row.idempotencyKey, null);
    assert.equal(row.idempotencyPayload, null);
  });
});

test("Customer catalogue detail: one product and one store", async (t) => {
  const [variantRow] = await db
    .select()
    .from(productVariants)
    .where(eq(productVariants.id, bakeryVariantId));
  assert.ok(variantRow, "the bakery fixture variant exists");
  const [dbProduct] = await db
    .select()
    .from(products)
    .where(eq(products.id, variantRow.productId));
  assert.ok(dbProduct);
  const [dbStore] = await db.select().from(stores).where(eq(stores.id, bakeryStoreId));
  assert.ok(dbStore);

  await t.test("1. the product comes back with its images, its variants and its store", async () => {
    const res = await request(app).get(`/api/v1/customer/products/${dbProduct.id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    assert.equal(res.body.product.id, dbProduct.id);
    assert.equal(res.body.product.name, dbProduct.name);
    assert.equal(res.body.product.description, dbProduct.description);
    assert.equal(res.body.product.unitType, dbProduct.unitType);
    assert.equal(res.body.product.isAvailable, dbProduct.isAvailable);
    assert.equal(res.body.product.maxQtyPerOrder, dbProduct.maxQtyPerOrder);

    const imageRows = await db
      .select()
      .from(productImages)
      .where(eq(productImages.productId, dbProduct.id));
    assert.deepEqual(
      [...res.body.product.images].sort(),
      imageRows.map((img) => img.imageUrl).sort(),
      "every image, in the same set the store side holds",
    );

    const bodyVariants = res.body.product.variants as Array<Record<string, unknown>>;
    assert.ok(bodyVariants.length > 0);
    assert.deepEqual(
      Object.keys(bodyVariants[0]).sort(),
      [
        "discountEndsAt",
        "discountType",
        "discountValue",
        "finalPricePiasters",
        "id",
        "isAvailable",
        "label",
        "pricePiasters",
        "unitType",
      ],
    );
    const bodyVariant = bodyVariants.find((v) => v.id === bakeryVariantId);
    assert.ok(bodyVariant, "the variant the fixture orders by is in the list");
    assert.equal(typeof bodyVariant.finalPricePiasters, "number");

    assert.deepEqual(Object.keys(res.body.store).sort(), [
      "estimatedDeliveryMinutes",
      "id",
      "isOpen",
      "name",
    ]);
    assert.equal(res.body.store.id, bakeryStoreId);
    assert.equal(res.body.store.name, dbStore.name);
    assert.equal(res.body.store.estimatedDeliveryMinutes, 25);

    assertNoInternalFields(res.body, "the product page");
  });

  await t.test("2. an unknown product is not found", async () => {
    const res = await request(app).get("/api/v1/customer/products/99999999");
    assert.equal(res.status, 404);
  });

  await t.test("3. a store with no hours recorded lists none and counts as open", async () => {
    await db.delete(storeWorkingHours).where(eq(storeWorkingHours.storeId, bakeryStoreId));

    const res = await request(app).get(`/api/v1/customer/stores/${bakeryStoreId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    assert.deepEqual(Object.keys(res.body.store).sort(), [
      "addressText",
      "categoryId",
      "categoryNameAr",
      "estimatedDeliveryMinutes",
      "id",
      "isOpen",
      "logoUrl",
      "name",
      "phone",
      "ratingAvg",
      "ratingCount",
      "workingHours",
    ]);
    assert.equal(res.body.store.phone, dbStore.phone);
    assert.equal(res.body.store.addressText, dbStore.addressText);
    assert.equal(res.body.store.estimatedDeliveryMinutes, 25);
    assert.deepEqual(res.body.store.workingHours, [], "nothing recorded, nothing listed");
    assert.equal(
      res.body.store.isOpen,
      true,
      "an unscheduled store is open, which is what the rest of the code decides",
    );

    assertNoInternalFields(res.body, "the store page");
  });

  await t.test("4. the week's hours are the store's own rows, in day order", async () => {
    const saved = await request(app)
      .put("/api/v1/store/working-hours")
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({
        hours: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          openTime: "09:00",
          closeTime: "23:00",
          isClosedDay: dayOfWeek === 0,
        })),
      });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const res = await request(app).get(`/api/v1/customer/stores/${bakeryStoreId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const hours = res.body.store.workingHours as Array<Record<string, unknown>>;
    assert.equal(hours.length, 7);
    assert.deepEqual(
      hours.map((h) => h.dayOfWeek),
      [0, 1, 2, 3, 4, 5, 6],
    );
    assert.deepEqual(Object.keys(hours[0]).sort(), [
      "closeTime",
      "dayOfWeek",
      "isClosedDay",
      "openTime",
    ]);
    assert.equal(hours[0].isClosedDay, true);
    assert.equal(hours[1].openTime, "09:00");
    assert.equal(hours[1].closeTime, "23:00");
    assert.equal(typeof res.body.store.isOpen, "boolean");

    // The fixture store had no hours before this test, and the rest of the suite orders from it.
    await db.delete(storeWorkingHours).where(eq(storeWorkingHours.storeId, bakeryStoreId));
  });

  await t.test("5. an unknown store is not found", async () => {
    const res = await request(app).get("/api/v1/customer/stores/99999999");
    assert.equal(res.status, 404);
  });
});

test("Customer confirms receipt on a delivered order", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}73`.slice(0, 11), "عميل الاستلام");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const addrRes = await request(app).post("/api/v1/customer/addresses").set(auth).send({
    areaId: nabrohAreaId,
    label: "البيت",
    street: "نبروه",
    lat: 31.189,
    lng: 31.301,
    isDefault: true,
  });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  const placeOrder = async () => {
    await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: bakeryVariantId, quantity: 1 });
    const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    return { orderId: co.body.order.id as number, stopId: co.body.stops[0].id as number };
  };

  const deliverOrder = async (orderId: number, stopId: number) => {
    await request(app)
      .post(`/api/v1/store/stops/${stopId}/accept`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`);
    await request(app)
      .post(`/api/v1/shipping-company/orders/${orderId}/assign-driver`)
      .set("Authorization", `Bearer ${fixtureCompanyToken}`)
      .send({ driverId: driver1Id });
    const arrive = await request(app)
      .post(`/api/v1/driver/stops/${stopId}/arrive`)
      .set("Authorization", `Bearer ${driver1Token}`)
      .send({ lat: 31.189, lng: 31.301 });
    await request(app)
      .post(`/api/v1/store/stops/${stopId}/verify-pickup`)
      .set("Authorization", `Bearer ${bakeryStaffToken}`)
      .send({ code: arrive.body.pickupCode });
    const deliver = await request(app)
      .post(`/api/v1/driver/orders/${orderId}/deliver`)
      .set("Authorization", `Bearer ${driver1Token}`);
    assert.equal(deliver.status, 200, JSON.stringify(deliver.body));
  };

  const { orderId, stopId } = await placeOrder();
  await deliverOrder(orderId, stopId);

  let confirmedAt = "";

  await t.test("1. a delivered order takes the confirmation, and no money moves", async () => {
    const ledgerBefore = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, orderId));
    const [before] = await db.select().from(parentOrders).where(eq(parentOrders.id, orderId));
    assert.equal(before.customerConfirmedAt, null);

    const res = await request(app).post(`/api/v1/orders/${orderId}/confirm-receipt`).set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.order.customerConfirmedAt, "the answer carries the stamp");
    assert.equal(res.body.order.displayStatus, "delivered");
    confirmedAt = res.body.order.customerConfirmedAt as string;

    const [after] = await db.select().from(parentOrders).where(eq(parentOrders.id, orderId));
    assert.ok(after.customerConfirmedAt);
    assert.equal(after.customerConfirmedAt.toISOString(), confirmedAt);
    assert.equal(after.totalPlatformCommissionPiasters, before.totalPlatformCommissionPiasters);

    const ledgerAfter = await db
      .select()
      .from(financialLedger)
      .where(eq(financialLedger.parentOrderId, orderId));
    assert.equal(
      ledgerAfter.length,
      ledgerBefore.length,
      "confirming receipt writes no ledger row",
    );
  });

  await t.test("2. a second call answers the same thing and changes nothing", async () => {
    const res = await request(app).post(`/api/v1/orders/${orderId}/confirm-receipt`).set(auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.order.customerConfirmedAt, confirmedAt);

    const [row] = await db.select().from(parentOrders).where(eq(parentOrders.id, orderId));
    assert.equal(row.customerConfirmedAt?.toISOString(), confirmedAt, "the first stamp stands");
  });

  await t.test("3. an order that has not been delivered is refused with a code", async () => {
    const fresh = await placeOrder();
    const res = await request(app)
      .post(`/api/v1/orders/${fresh.orderId}/confirm-receipt`)
      .set(auth);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "ORDER_NOT_DELIVERED");

    const [row] = await db.select().from(parentOrders).where(eq(parentOrders.id, fresh.orderId));
    assert.equal(row.customerConfirmedAt, null);
  });

  await t.test("4. another customer's order is not found", async () => {
    const other = await loginCustomer(`012${suffix}74`.slice(0, 11), "عميل تاني");
    const res = await request(app)
      .post(`/api/v1/orders/${orderId}/confirm-receipt`)
      .set("Authorization", `Bearer ${other.accessToken}`);
    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "NOT_FOUND");
  });

  await t.test("5. the confirmation is optional: an unconfirmed order is still rated", async () => {
    const second = await placeOrder();
    await deliverOrder(second.orderId, second.stopId);

    const rate = await request(app)
      .post(`/api/v1/orders/${second.orderId}/rate`)
      .set(auth)
      .send({ storeRatings: [{ orderStopId: second.stopId, rating: 4 }] });
    assert.equal(rate.status, 201, JSON.stringify(rate.body));

    const [row] = await db
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, second.orderId));
    assert.equal(row.customerConfirmedAt, null, "the rating needed no confirmation");

    // The stamp is still there to be taken afterwards, and the delivery never waited for it.
    const confirm = await request(app)
      .post(`/api/v1/orders/${second.orderId}/confirm-receipt`)
      .set(auth);
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  });
});

test("Reorder: a past order goes back into the cart", async (t) => {
  const suffix = String(Date.now()).slice(-6);
  const cust = await loginCustomer(`012${suffix}75`.slice(0, 11), "عميل إعادة الطلب");
  const auth = { Authorization: `Bearer ${cust.accessToken}` };

  const addrRes = await request(app).post("/api/v1/customer/addresses").set(auth).send({
    areaId: nabrohAreaId,
    label: "البيت",
    street: "نبروه",
    lat: 31.189,
    lng: 31.301,
    isDefault: true,
  });
  assert.equal(addrRes.status, 201, JSON.stringify(addrRes.body));
  const addressId = addrRes.body.address.id as number;

  // A two-store past order, with a note on one line.
  await request(app)
    .post("/api/v1/cart/items")
    .set(auth)
    .send({ variantId: bakeryVariantId, quantity: 2, notes: "بلا بلاستيك" });
  await request(app)
    .post("/api/v1/cart/items")
    .set(auth)
    .send({ variantId: milkVariantId, quantity: 1 });
  const co = await request(app).post("/api/v1/orders/checkout").set(auth).send({ addressId });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const orderId = co.body.order.id as number;

  const [bakeryVariant] = await db
    .select()
    .from(productVariants)
    .where(eq(productVariants.id, bakeryVariantId));
  assert.ok(bakeryVariant);
  const [bakeryProduct] = await db
    .select()
    .from(products)
    .where(eq(products.id, bakeryVariant.productId));
  assert.ok(bakeryProduct);
  const [bakeryStore] = await db.select().from(stores).where(eq(stores.id, bakeryStoreId));
  assert.ok(bakeryStore);

  const clearCart = async () => {
    await request(app).delete("/api/v1/cart").set(auth);
  };
  const reorder = async () => request(app).post(`/api/v1/orders/${orderId}/reorder`).set(auth);
  const cartLines = async () => {
    const cart = await request(app).get("/api/v1/cart").set(auth);
    assert.equal(cart.status, 200, JSON.stringify(cart.body));
    return cart.body.cart.stores.flatMap(
      (group: { items: Array<Record<string, unknown>> }) => group.items,
    ) as Array<Record<string, unknown>>;
  };

  await t.test("1. the items land in the cart with their quantities and notes", async () => {
    const res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.skipped, []);

    const added = res.body.added as Array<Record<string, unknown>>;
    assert.equal(added.length, 2);
    assert.deepEqual(Object.keys(added[0]).sort(), [
      "productId",
      "productName",
      "quantity",
      "storeId",
      "storeName",
      "variantId",
      "variantLabel",
    ]);
    const bakeryLine = added.find((line) => line.variantId === bakeryVariantId);
    assert.ok(bakeryLine);
    assert.equal(bakeryLine.quantity, 2);
    assert.equal(bakeryLine.storeId, bakeryStoreId);
    assert.equal(bakeryLine.productName, bakeryProduct.name);

    const lines = await cartLines();
    assert.equal(lines.length, 2);
    const cartBakery = lines.find((line) => line.variantId === bakeryVariantId);
    assert.equal(cartBakery?.quantity, 2);
    assert.equal(cartBakery?.notes, "بلا بلاستيك");
    assert.equal(res.body.cart.stopsCount, 2);
  });

  await t.test("2. a line that cannot be bought is skipped, the rest still land", async () => {
    await clearCart();
    await db
      .update(productVariants)
      .set({ isAvailable: false })
      .where(eq(productVariants.id, bakeryVariantId));

    const res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const skipped = res.body.skipped as Array<Record<string, unknown>>;
    assert.equal(skipped.length, 1);
    assert.deepEqual(Object.keys(skipped[0]).sort(), [
      "message",
      "productName",
      "reason",
      "storeId",
      "storeName",
      "variantId",
      "variantLabel",
    ]);
    assert.equal(skipped[0].reason, "VARIANT_PAUSED");
    assert.equal(skipped[0].storeName, bakeryStore.name);
    assert.equal((res.body.added as unknown[]).length, 1, "the other store still came back");

    const lines = await cartLines();
    assert.deepEqual(
      lines.map((line) => line.variantId),
      [milkVariantId],
    );

    await db
      .update(productVariants)
      .set({ isAvailable: true })
      .where(eq(productVariants.id, bakeryVariantId));
  });

  await t.test("3. an archived product, a closed store and an over-limit line are each named", async () => {
    await clearCart();
    await db
      .update(products)
      .set({ isArchived: true })
      .where(eq(products.id, bakeryProduct.id));
    let res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.skipped[0].reason, "PRODUCT_ARCHIVED");
    await db
      .update(products)
      .set({ isArchived: false })
      .where(eq(products.id, bakeryProduct.id));

    await clearCart();
    await db
      .update(stores)
      .set({ manualOverride: "force_closed" })
      .where(eq(stores.id, bakeryStoreId));
    res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.skipped[0].reason, "STORE_CLOSED");
    await db
      .update(stores)
      .set({ manualOverride: "auto" })
      .where(eq(stores.id, bakeryStoreId));

    await clearCart();
    const originalMax = bakeryProduct.maxQtyPerOrder;
    await db.update(products).set({ maxQtyPerOrder: 1 }).where(eq(products.id, bakeryProduct.id));
    res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const overLimit = (res.body.skipped as Array<Record<string, unknown>>).find(
      (line) => line.variantId === bakeryVariantId,
    );
    assert.ok(overLimit);
    assert.equal(overLimit.reason, "MAX_QTY_EXCEEDED");
    assert.match(String(overLimit.message), /1/);
    await db
      .update(products)
      .set({ maxQtyPerOrder: originalMax })
      .where(eq(products.id, bakeryProduct.id));

    // The limit was respected, not worked around: the cart never took the line.
    const lines = await cartLines();
    assert.equal(
      lines.some((line) => line.variantId === bakeryVariantId),
      false,
    );
  });

  await t.test("4. the cart's own store limit still applies", async () => {
    await clearCart();
    await request(app)
      .post("/api/v1/cart/items")
      .set(auth)
      .send({ variantId: milkVariantId, quantity: 1 });
    await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ maxStoresPerOrder: 1 });

    const res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const skipped = res.body.skipped as Array<Record<string, unknown>>;
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, "MAX_STORES_EXCEEDED");
    assert.equal(skipped[0].storeId, bakeryStoreId);

    await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ maxStoresPerOrder: 4 });
  });

  await t.test("5. a line whose item is gone is named from the order's own snapshot", async () => {
    await clearCart();
    const stopRows = await db
      .select()
      .from(orderStops)
      .where(eq(orderStops.parentOrderId, orderId));
    const bakeryStopId = stopRows.find((stop) => stop.storeId === bakeryStoreId)!.id;
    await db
      .update(orderItems)
      .set({ variantId: null })
      .where(
        and(eq(orderItems.orderStopId, bakeryStopId), eq(orderItems.variantId, bakeryVariantId)),
      );

    const res = await reorder();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const gone = (res.body.skipped as Array<Record<string, unknown>>).find(
      (line) => line.reason === "ITEM_REMOVED",
    );
    assert.ok(gone, JSON.stringify(res.body.skipped));
    assert.equal(gone.productName, bakeryProduct.name);
    assert.equal(gone.variantId, null);
  });

  await t.test("6. another customer's order is not found", async () => {
    const other = await loginCustomer(`012${suffix}76`.slice(0, 11), "عميل تاني");
    const res = await request(app)
      .post(`/api/v1/orders/${orderId}/reorder`)
      .set("Authorization", `Bearer ${other.accessToken}`);
    assert.equal(res.status, 404, JSON.stringify(res.body));
  });
});

test("Public app settings: support contacts and the minimum order, with nothing internal", async (t) => {
  const publicFields = [
    "minOrderAmountPiasters",
    "minOrderEnabled",
    "supportEmail",
    "supportPhone",
    "supportWhatsapp",
    "termsUrl",
  ];

  await t.test("1. it answers with no token, and only the public fields", async () => {
    const res = await request(app).get("/api/v1/customer/app-settings");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), publicFields);
    assertNoInternalFields(res.body, "the app settings");

    for (const field of [
      "fallbackCommissionBps",
      "extraStoreFeePiasters",
      "maxStoresPerOrder",
      "storeSlaMinutes",
      "substitutionDecisionMinutes",
      "geofenceSoftMeters",
      "geofenceHardMeters",
      "autoBanFailedCodThreshold",
      "driverPickupNudgeMinutes",
      "storeReplacementAttempts",
      "archivedProductRetentionDays",
      "showDeliveryFeeBeforeCart",
      "maxOrderEnabled",
      "maxOrderAmountPiasters",
    ]) {
      assert.equal(field in res.body, false, `${field} must not be public`);
    }
  });

  await t.test("2. the admin sets the contacts and the app reads them back", async () => {
    const patched = await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        supportPhone: "01000000009",
        supportWhatsapp: "01000000010",
        supportEmail: "help@otlobin.test",
        termsUrl: "https://otlobin.test/terms",
      });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));

    const res = await request(app).get("/api/v1/customer/app-settings");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.supportPhone, "01000000009");
    assert.equal(res.body.supportWhatsapp, "01000000010");
    assert.equal(res.body.supportEmail, "help@otlobin.test");
    assert.equal(res.body.termsUrl, "https://otlobin.test/terms");

    // The minimum order is the platform's real setting, read and not copied.
    const [row] = await db.select().from(platformSettings).where(eq(platformSettings.id, 1));
    assert.equal(res.body.minOrderEnabled, row.minOrderEnabled);
    assert.equal(res.body.minOrderAmountPiasters, row.minOrderAmountPiasters);
  });

  await t.test("3. a bad email or a link that is not a link is refused", async () => {
    const badEmail = await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ supportEmail: "not-an-email" });
    assert.equal(badEmail.status, 400, JSON.stringify(badEmail.body));

    const badUrl = await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ termsUrl: "otlobin.test/terms" });
    assert.equal(badUrl.status, 400, JSON.stringify(badUrl.body));
  });
});
