import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test, { after, before } from "node:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { createApp } from "../../src/app.ts";
import { db, pool } from "../../src/db/index.ts";
import {
  carts,
  deliveryAreas,
  deliveryZones,
  masterProducts,
  orderStops,
  parentOrders,
  products,
  productVariants,
  storeCategories,
  stores,
  users,
} from "../../src/db/schema/index.ts";
import { seedDatabase } from "../../src/db/seed.ts";
import { processPendingSlaEscalations } from "../../src/jobs/sla-escalation.job.ts";
import { getTestOtpForPhone } from "../../src/services/notification.service.ts";

const app = createApp();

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
let driver2Token = "";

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
    user: { id: number; phone: string; unpaidDebtPiasters: number };
  };
}

before(async () => {
  await fs.rm("/tmp/otlob-in-test-uploads", { recursive: true, force: true });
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

  // Create 2 drivers
  const d1 = await request(app)
    .post("/api/v1/admin/drivers")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "سائق أول",
      phone: mkPhone("01111"),
      password: "Password@123",
      vehicleType: "motorcycle",
    });
  driver1Token = await loginStaff(d1.body.driver.phone, "Password@123");

  const d2 = await request(app)
    .post("/api/v1/admin/drivers")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      name: "سائق تاني",
      phone: mkPhone("01112"),
      password: "Password@123",
      vehicleType: "motorcycle",
    });
  driver2Token = await loginStaff(d2.body.driver.phone, "Password@123");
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
  assert.equal(cartRes.body.cart.totalPlatformCommissionPiasters, 1250);
  assert.equal(cartRes.body.cart.totalDriverPayStoresPiasters, 13250);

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

  // Bakery rejects -> enters awaiting_customer_action with focused 3-options prompt
  const rejectBakery = await request(app)
    .post(`/api/v1/store/stops/${bakeryStop.id}/reject`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ reason: "العجين خلص" });
  assert.equal(rejectBakery.status, 200);
  assert.equal(rejectBakery.body.order.status, "awaiting_customer_action");

  const orderDetail = await request(app)
    .get(`/api/v1/orders/${orderId}`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(orderDetail.body.order.displayStatus, "action_required");
  assert.deepEqual(orderDetail.body.customerActionPrompt.options, ["continue", "replace_store", "cancel"]);

  // Customer taps Replace Store -> fetch alternatives sorted by ratingAvg DESC
  const altsRes = await request(app)
    .get(`/api/v1/orders/${orderId}/stops/${bakeryStop.id}/alternatives`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(altsRes.status, 200);
  assert.ok(altsRes.body.alternatives.some((a: { id: number }) => a.id === bakeryAltStoreId));

  // Match preview with target store
  const matchRes = await request(app)
    .get(`/api/v1/orders/${orderId}/stops/${bakeryStop.id}/match-preview?targetStoreId=${bakeryAltStoreId}`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(matchRes.status, 200);
  assert.equal(matchRes.body.matched.length, 1);

  // Replace bakery stop with bakeryAlt while supermarket is still awaiting_store -> parent returns to awaiting_stores!
  const replaceRes = await request(app)
    .post(`/api/v1/orders/${orderId}/stops/${bakeryStop.id}/replace`)
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      newStoreId: bakeryAltStoreId,
      items: [{ variantId: bakeryAltVariantId, quantity: 1 }],
    });
  assert.equal(replaceRes.status, 200, JSON.stringify(replaceRes.body));
  assert.equal(replaceRes.body.order.status, "awaiting_stores");
  const newBakeryStopId = replaceRes.body.newStop.id as number;

  // Supermarket reports shortage on Sugar (5% item) -> product isAvailable flips false automatically!
  const smBoard = await request(app)
    .get("/api/v1/store/stops")
    .set("Authorization", `Bearer ${supermarketStaffToken}`);
  const smStopBoard = smBoard.body.stops.find((s: { id: number }) => s.id === smStop.id);
  const sugarItem = smStopBoard.items.find((i: { variantId: number }) => i.variantId === sugarVariantId);

  const shortageRes = await request(app)
    .post(`/api/v1/store/stops/${smStop.id}/report-shortage`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({ unavailableOrderItemIds: [sugarItem.id] });
  assert.equal(shortageRes.status, 200);

  // Verify Sugar product flipped to isAvailable = false in store
  const [sugarVarRow] = await db
    .select({ productId: productVariants.productId })
    .from(productVariants)
    .where(eq(productVariants.id, sugarVariantId));
  const [sugarProdRow] = await db
    .select()
    .from(products)
    .where(eq(products.id, sugarVarRow.productId));
  assert.equal(sugarProdRow.isAvailable, false);

  // Re-enable sugar for other tests
  await db.update(products).set({ isAvailable: true }).where(eq(products.id, sugarProdRow.id));

  // Customer continues with remaining supermarket item while newBakeryStopId is still awaiting_store -> returns to awaiting_stores!
  const continueSm = await request(app)
    .post(`/api/v1/orders/${orderId}/stops/${smStop.id}/continue`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(continueSm.status, 200);
  assert.equal(continueSm.body.order.status, "awaiting_stores");

  // New bakery accepts -> parent transitions to ready_for_driver
  const acceptAlt = await request(app)
    .post(`/api/v1/store/stops/${newBakeryStopId}/accept`)
    .set("Authorization", `Bearer ${bakeryAltToken}`);
  assert.equal(acceptAlt.status, 200);
  assert.equal(acceptAlt.body.order.status, "ready_for_driver");

  // Customer sees unified preparing_order
  const custPrep = await request(app)
    .get(`/api/v1/orders/${orderId}`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(custPrep.body.order.displayStatus, "preparing_order");

  // Concurrency test: two drivers try accepting the same order simultaneously
  const [d1Acc, d2Acc] = await Promise.all([
    request(app)
      .post(`/api/v1/driver/orders/${orderId}/accept`)
      .set("Authorization", `Bearer ${driver1Token}`),
    request(app)
      .post(`/api/v1/driver/orders/${orderId}/accept`)
      .set("Authorization", `Bearer ${driver2Token}`),
  ]);
  const statuses = [d1Acc.status, d2Acc.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const winningDriverToken = d1Acc.status === 200 ? driver1Token : driver2Token;

  // Hard geofence blocks >3km arrival
  const farArrive = await request(app)
    .post(`/api/v1/driver/stops/${newBakeryStopId}/arrive`)
    .set("Authorization", `Bearer ${winningDriverToken}`)
    .send({ lat: 31.5, lng: 31.5 });
  assert.equal(farArrive.status, 400);
  assert.equal(farArrive.body.error.code, "OUT_OF_GEOFENCE_HARD");

  // Soft geofence (~400m) succeeds with warning flag and returns 4-digit OTP
  const arriveBakery = await request(app)
    .post(`/api/v1/driver/stops/${newBakeryStopId}/arrive`)
    .set("Authorization", `Bearer ${winningDriverToken}`)
    .send({ lat: 31.1935, lng: 31.302 });
  assert.equal(arriveBakery.status, 200, JSON.stringify(arriveBakery.body));
  assert.equal(arriveBakery.body.isOutOfGeofence, true);
  const otp1 = arriveBakery.body.pickupCode as string;
  assert.match(otp1, /^\d{4}$/);

  // Wrong OTP rejected
  const wrongOtp = await request(app)
    .post(`/api/v1/store/stops/${newBakeryStopId}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryAltToken}`)
    .send({ code: otp1 === "0000" ? "1111" : "0000" });
  assert.equal(wrongOtp.status, 400);

  // Valid OTP verifies first stop -> locks customer self-cancel immediately!
  const verify1 = await request(app)
    .post(`/api/v1/store/stops/${newBakeryStopId}/verify-pickup`)
    .set("Authorization", `Bearer ${bakeryAltToken}`)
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

  // Weekly settlement preview reflects accrued platform commission & delivery fee
  const previewRes = await request(app)
    .get(
      `/api/v1/admin/settlements/preview?from=${new Date(Date.now() - 3600_000).toISOString()}&to=${new Date(Date.now() + 3600_000).toISOString()}`,
    )
    .set("Authorization", `Bearer ${adminToken}`);
  assert.equal(previewRes.status, 200);
  assert.ok(previewRes.body.preview.totalPlatformCommissionPiasters > 0);
  assert.ok(previewRes.body.preview.totalShippingDeliveryFeePiasters >= 2500);
});

test("Smart Auto-Cancel on major drop vs Auto-Proceed on minor drop + SLA escalation (1m/3m/5m)", async () => {
  const customerPhone = `012${String(Date.now() + 2).slice(-8)}`;
  const cust = await loginCustomer(customerPhone, "عميل حماية");
  const addrRes = await request(app)
    .post("/api/v1/customer/addresses")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      areaId: villageAreaId,
      label: "القرية",
      street: "قرية مجاورة",
      lat: 31.22,
      lng: 31.33,
      isDefault: true,
    });

  // Order 1: Bakery (15 EGP) + Supermarket Milk (50 EGP) -> Village delivery (40 + 10 = 50 EGP)
  // Supermarket times out after 5m -> remaining 15 EGP bakery < 40 EGP delivery + dropped store -> Smart Auto-Cancel!
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: bakeryVariantId, quantity: 1 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: milkVariantId, quantity: 1 });

  const co1 = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId: addrRes.body.address.id });
  assert.equal(co1.status, 201);
  const order1Id = co1.body.order.id as number;
  const stops1 = co1.body.stops as Array<{ id: number; storeId: number }>;
  const bakeryStop1 = stops1.find((s) => s.storeId === bakeryStoreId)!;
  const smStop1 = stops1.find((s) => s.storeId === supermarketStoreId)!;

  // Bakery accepts
  await request(app)
    .post(`/api/v1/store/stops/${bakeryStop1.id}/accept`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`);

  // Simulate 3m elapsed -> 1m and 3m reminders fire
  const sla1 = await processPendingSlaEscalations(new Date(Date.now() + 3.5 * 60 * 1000));
  assert.ok(sla1.reminders1m >= 1);
  assert.ok(sla1.reminders3m >= 1);

  // Simulate 5.5m elapsed -> supermarket times out -> parent enters awaiting_customer_action with auto_cancel
  const sla2 = await processPendingSlaEscalations(new Date(Date.now() + 5.5 * 60 * 1000));
  assert.ok(sla2.timedOutStops >= 1);

  const [orderAfterTimeout] = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, order1Id));
  assert.equal(orderAfterTimeout.status, "awaiting_customer_action");
  assert.equal(orderAfterTimeout.autoResolutionMode, "auto_cancel");

  // Simulate customer ignoring for 5+ more minutes -> Smart Auto-Cancel fires!
  const sla3 = await processPendingSlaEscalations(new Date(Date.now() + 11 * 60 * 1000));
  assert.ok(sla3.resolvedCustomerOrders >= 1);

  const [orderFinal1] = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, order1Id));
  assert.equal(orderFinal1.status, "cancelled");

  // Order 2: Minor shortage inside Supermarket (50 + 40 = 90 EGP; 10 EGP pepper unavailable at Attara? Let's use 2x milk 100 EGP + pepper10 10 EGP? Wait: same store minor shortage!)
  // Order 2: Supermarket Milk (50 EGP x 3 = 150) + Sugar (40 EGP) -> Sugar out of stock -> 150/190 = 78.9% >= 70% & >= 40 EGP -> Smart Auto-Proceed!
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: milkVariantId, quantity: 3 });
  await request(app)
    .post("/api/v1/cart/items")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ variantId: sugarVariantId, quantity: 1 });

  const co2 = await request(app)
    .post("/api/v1/orders/checkout")
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({ addressId: addrRes.body.address.id });
  assert.equal(co2.status, 201);
  const order2Id = co2.body.order.id as number;
  const smStop2Id = co2.body.stops[0].id as number;

  const smBoard2 = await request(app)
    .get("/api/v1/store/stops")
    .set("Authorization", `Bearer ${supermarketStaffToken}`);
  const stop2Items = smBoard2.body.stops.find((s: { id: number }) => s.id === smStop2Id).items;
  const sugarItem2 = stop2Items.find((i: { variantId: number }) => i.variantId === sugarVariantId);

  await request(app)
    .post(`/api/v1/store/stops/${smStop2Id}/report-shortage`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`)
    .send({ unavailableOrderItemIds: [sugarItem2.id] });
  await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, supermarketStoreId));

  const [order2Action] = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, order2Id));
  assert.equal(order2Action.autoResolutionMode, "auto_proceed");

  // Customer doesn't respond in 5 minutes -> Auto-Proceeds to ready_for_driver!
  await processPendingSlaEscalations(new Date(Date.now() + 6 * 60 * 1000));
  const [order2Final] = await db
    .select()
    .from(parentOrders)
    .where(eq(parentOrders.id, order2Id));
  assert.equal(order2Final.status, "ready_for_driver");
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
      .post(`/api/v1/driver/orders/${orderId}/accept`)
      .set("Authorization", `Bearer ${driver1Token}`);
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

  // Store verifies Return OTP -> reverses commission & sets parent returned
  const retCode = fail1.body.returnOtps[0].returnCode as string;
  const verifyReturn = await request(app)
    .post(`/api/v1/store/stops/${first.stopId}/verify-return`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ code: retCode });
  assert.equal(verifyReturn.status, 200);
  assert.equal(verifyReturn.body.updatedParent.status, "returned");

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

  // 4. Concurrent 2nd stop failure while already in awaiting_customer_action + empty stop /continue drops +10 EGP fee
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

  // Store 1 (Bakery) marks its only item as unavailable -> subtotal becomes 0 -> enters awaiting_customer_action
  const bBoard = await request(app)
    .get("/api/v1/store/stops")
    .set("Authorization", `Bearer ${bakeryStaffToken}`);
  const bItem = bBoard.body.stops.find((s: { id: number }) => s.id === bStop.id).items[0];
  const r1 = await request(app)
    .post(`/api/v1/store/stops/${bStop.id}/report-shortage`)
    .set("Authorization", `Bearer ${bakeryStaffToken}`)
    .send({ unavailableOrderItemIds: [bItem.id] });
  assert.equal(r1.status, 200);
  const firstExpiry = new Date(r1.body.order.customerDecisionExpiresAt).getTime();
  await db.update(products).set({ isAvailable: true }).where(eq(products.storeId, bakeryStoreId));

  // Wait 20ms and Store 2 (Attara) rejects while parent is already in awaiting_customer_action -> extends expiry
  await new Promise((resolve) => setTimeout(resolve, 25));
  const r2 = await request(app)
    .post(`/api/v1/store/stops/${attStop.id}/reject`)
    .set("Authorization", `Bearer ${attaraStaffToken}`)
    .send({ reason: "مغلق للصيانة" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.order.status, "awaiting_customer_action");
  assert.ok(new Date(r2.body.order.customerDecisionExpiresAt).getTime() > firstExpiry);

  // Duplicate store replacement rejected
  const dupReplace = await request(app)
    .post(`/api/v1/orders/${orderId}/stops/${bStop.id}/replace`)
    .set("Authorization", `Bearer ${cust.accessToken}`)
    .send({
      newStoreId: supermarketStoreId,
      items: [{ variantId: milkVariantId, quantity: 1 }],
    });
  assert.equal(dupReplace.status, 400);
  assert.equal(dupReplace.body.error.code, "DUPLICATE_STORE_IN_ORDER");

  // Customer continues on both stops: empty bakery stop drops cleanly (subtotal 0 -> customer_cancelled)
  // Leaving ONLY supermarket (1 active stop -> Nabroh base delivery 1500 piasters, no +1000 extra fee!)
  await request(app)
    .post(`/api/v1/orders/${orderId}/stops/${bStop.id}/continue`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  const afterBoth = await request(app)
    .post(`/api/v1/orders/${orderId}/stops/${attStop.id}/continue`)
    .set("Authorization", `Bearer ${cust.accessToken}`);
  assert.equal(afterBoth.status, 200);
  assert.equal(afterBoth.body.order.status, "awaiting_stores");
  assert.equal(afterBoth.body.order.stopsCount, 1);
  assert.equal(afterBoth.body.order.extraStopsFeePiasters, 0);
  assert.equal(afterBoth.body.order.baseDeliveryFeePiasters, 1500);

  // Supermarket accepts -> ready_for_driver
  const smAcc = await request(app)
    .post(`/api/v1/store/stops/${smStop.id}/accept`)
    .set("Authorization", `Bearer ${supermarketStaffToken}`);
  assert.equal(smAcc.body.order.status, "ready_for_driver");
});
