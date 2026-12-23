import { and, asc, desc, eq, ilike, inArray } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import {
  banners,
  productImages,
  products,
  productVariants,
  storeCategories,
  stores,
  storeSubCategories,
  storeWorkingHours,
} from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { haversineDistanceMeters } from "../../services/geo.service.ts";
import { computeEstimatedDeliveryMinutes, getVariantNetPrice } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";
import { notFound } from "../../utils/errors.ts";
import {
  customerIdParam,
  globalSearchQuery,
  homeQuery,
  listStoresQuery,
  storeProductsQuery,
} from "./customer.schema.ts";

export const catalogRouter = Router();

async function listActiveBanners() {
  return db
    .select({
      id: banners.id,
      imageUrl: banners.imageUrl,
      sortOrder: banners.sortOrder,
    })
    .from(banners)
    .where(eq(banners.isActive, true))
    .orderBy(asc(banners.sortOrder), asc(banners.id));
}

async function listActiveCategories() {
  return db
    .select({
      id: storeCategories.id,
      slug: storeCategories.slug,
      nameAr: storeCategories.nameAr,
      nameEn: storeCategories.nameEn,
      iconUrl: storeCategories.iconUrl,
      allowMultiStop: storeCategories.allowMultiStop,
      sortOrder: storeCategories.sortOrder,
    })
    .from(storeCategories)
    .where(eq(storeCategories.isActive, true))
    .orderBy(asc(storeCategories.sortOrder), asc(storeCategories.id));
}

async function listCustomerStores(options: {
  categoryId?: number;
  search?: string;
  openOnly?: boolean;
  lat?: number;
  lng?: number;
  limit?: number;
  maxStoreDistanceKm: number | null;
}) {
  const conditions = [eq(stores.isApproved, true), eq(storeCategories.isActive, true)];
  if (options.categoryId) conditions.push(eq(stores.categoryId, options.categoryId));
  if (options.search) conditions.push(ilike(stores.name, `%${options.search}%`));

  const rows = await db
    .select({ store: stores, category: storeCategories })
    .from(stores)
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(and(...conditions))
    .orderBy(desc(stores.ratingAvg), desc(stores.ratingCount));

  const openMap = await computeStoreOpenMap(
    db,
    rows.map((r) => r.store),
  );

  const hasCoords = options.lat !== undefined && options.lng !== undefined;
  let result = rows.map((r) => ({
    id: r.store.id,
    name: r.store.name,
    logoUrl: r.store.logoUrl,
    coverUrl: r.store.coverUrl,
    addressText: r.store.addressText,
    categoryId: r.category.id,
    categoryNameAr: r.category.nameAr,
    isOpen: openMap.get(r.store.id) ?? false,
    ratingAvg: r.store.ratingAvg,
    ratingCount: r.store.ratingCount,
    distanceMeters: hasCoords
      ? haversineDistanceMeters(options.lat!, options.lng!, r.store.lat, r.store.lng)
      : null,
  }));

  if (options.openOnly) {
    result = result.filter((s) => s.isOpen);
  }

  if (hasCoords) {
    if (options.maxStoreDistanceKm !== null) {
      const maxMeters = options.maxStoreDistanceKm * 1000;
      result = result.filter((s) => s.distanceMeters !== null && s.distanceMeters <= maxMeters);
    }
    result.sort((a, b) => {
      const distDiff = (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity);
      if (distDiff !== 0) return distDiff;
      if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
      return b.ratingCount - a.ratingCount;
    });
  }

  if (options.limit !== undefined) {
    result = result.slice(0, options.limit);
  }

  return result;
}

async function listFeaturedProducts(limit?: number) {
  const now = new Date();
  const baseQuery = db
    .select({ product: products, store: stores })
    .from(products)
    .innerJoin(stores, eq(products.storeId, stores.id))
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(
      and(
        eq(products.isFeatured, true),
        eq(products.isArchived, false),
        eq(products.isAvailable, true),
        eq(stores.isApproved, true),
        eq(storeCategories.isActive, true),
      ),
    )
    .orderBy(asc(products.featuredSortOrder), desc(products.updatedAt));

  const rows = limit !== undefined ? await baseQuery.limit(limit) : await baseQuery;
  const prodIds = rows.map((r) => r.product.id);
  const storeList = rows.map((r) => r.store);
  const openMap = storeList.length > 0 ? await computeStoreOpenMap(db, storeList, now) : new Map();

  const variants =
    prodIds.length > 0
      ? await db
          .select()
          .from(productVariants)
          .where(
            and(
              inArray(productVariants.productId, prodIds),
              eq(productVariants.isArchived, false),
              eq(productVariants.isAvailable, true),
            ),
          )
          .orderBy(asc(productVariants.sortOrder), asc(productVariants.id))
      : [];

  const images =
    prodIds.length > 0
      ? await db
          .select()
          .from(productImages)
          .where(inArray(productImages.productId, prodIds))
          .orderBy(asc(productImages.sortOrder), asc(productImages.id))
      : [];

  const firstVariantByProd = new Map<number, (typeof variants)[number]>();
  for (const v of variants) {
    if (!firstVariantByProd.has(v.productId)) firstVariantByProd.set(v.productId, v);
  }
  const firstImageByProd = new Map<number, string>();
  for (const img of images) {
    if (!firstImageByProd.has(img.productId)) firstImageByProd.set(img.productId, img.imageUrl);
  }

  return rows.map((r) => {
    const v = firstVariantByProd.get(r.product.id);
    return {
      productId: r.product.id,
      name: r.product.name,
      featuredLabel: r.product.featuredLabel,
      storeId: r.store.id,
      storeName: r.store.name,
      categoryId: r.store.categoryId,
      imageUrl: firstImageByProd.get(r.product.id) ?? null,
      variantId: v?.id ?? null,
      variantLabel: v?.label ?? null,
      unitType: v?.unitType ?? r.product.unitType,
      pricePiasters: v?.pricePiasters ?? null,
      startingPricePiasters: v ? getVariantNetPrice(v, now) : null,
      discountType: v?.discountType ?? null,
      discountValue: v?.discountValue ?? null,
      discountEndsAt: v?.discountEndsAt ?? null,
      isOpen: openMap.get(r.store.id) ?? false,
    };
  });
}

catalogRouter.get("/banners", async (_req, res) => {
  res.json({ banners: await listActiveBanners() });
});

catalogRouter.get("/categories", async (_req, res) => {
  res.json({ categories: await listActiveCategories() });
});

catalogRouter.get("/home", validate({ query: homeQuery }), async (req, res) => {
  const query = req.validatedQuery as z.infer<typeof homeQuery>;
  const settings = await getPlatformSettingsRow();

  const [bannerRows, categories, nearbyStores, featuredProducts] = await Promise.all([
    listActiveBanners(),
    listActiveCategories(),
    listCustomerStores({
      lat: query.lat,
      lng: query.lng,
      limit: query.storesLimit,
      maxStoreDistanceKm: settings.maxStoreDistanceKm,
    }),
    listFeaturedProducts(query.featuredLimit),
  ]);

  res.json({
    banners: bannerRows,
    categories,
    nearbyStores,
    featuredProducts,
    deliveryTime: {
      baseDeliveryMinutes: settings.baseDeliveryMinutes,
      extraStopDeliveryMinutes: settings.extraStopDeliveryMinutes,
    },
  });
});

// Store listing (delivery fees deliberately excluded)
catalogRouter.get("/stores", validate({ query: listStoresQuery }), async (req, res) => {
  const query = req.validatedQuery as z.infer<typeof listStoresQuery>;
  const settings = await getPlatformSettingsRow();
  const result = await listCustomerStores({
    categoryId: query.categoryId,
    search: query.search,
    openOnly: query.openOnly,
    lat: query.lat,
    lng: query.lng,
    maxStoreDistanceKm: settings.maxStoreDistanceKm,
  });

  res.json({ stores: result });
});

catalogRouter.get(
  "/stores/:id/products",
  validate({ params: customerIdParam, query: storeProductsQuery }),
  async (req, res) => {
    const storeId = Number(req.params.id);
    const query = req.validatedQuery as z.infer<typeof storeProductsQuery>;

    const [store] = await db
      .select()
      .from(stores)
      .where(and(eq(stores.id, storeId), eq(stores.isApproved, true)));
    if (!store) throw notFound("Store not found");

    const now = new Date();
    const openMap = await computeStoreOpenMap(db, [store], now);

    const subCategories = await db
      .select()
      .from(storeSubCategories)
      .where(and(eq(storeSubCategories.storeId, storeId), eq(storeSubCategories.isActive, true)))
      .orderBy(asc(storeSubCategories.sortOrder));

    const prodConds = [eq(products.storeId, storeId), eq(products.isArchived, false)];
    if (query.subCategoryId) prodConds.push(eq(products.subCategoryId, query.subCategoryId));
    if (query.search) {
      prodConds.push(ilike(products.name, `%${query.search}%`));
    }

    const productRows = await db.select().from(products).where(and(...prodConds));
    const prodIds = productRows.map((p) => p.id);

    const variantRows =
      prodIds.length > 0
        ? await db
            .select()
            .from(productVariants)
            .where(and(inArray(productVariants.productId, prodIds), eq(productVariants.isArchived, false)))
            .orderBy(asc(productVariants.sortOrder))
        : [];
    const imageRows =
      prodIds.length > 0
        ? await db
            .select()
            .from(productImages)
            .where(inArray(productImages.productId, prodIds))
            .orderBy(asc(productImages.sortOrder))
        : [];

    res.json({
      store: {
        id: store.id,
        name: store.name,
        logoUrl: store.logoUrl,
        coverUrl: store.coverUrl,
        isOpen: openMap.get(store.id) ?? false,
        ratingAvg: store.ratingAvg,
        ratingCount: store.ratingCount,
      },
      subCategories,
      products: productRows.map((p) => ({
        id: p.id,
        subCategoryId: p.subCategoryId,
        masterProductId: p.masterProductId,
        name: p.name,
        description: p.description,
        unitType: p.unitType,
        barcode: p.barcode,
        isAvailable: p.isAvailable,
        maxQtyPerOrder: p.maxQtyPerOrder,
        images: imageRows.filter((img) => img.productId === p.id).map((img) => img.imageUrl),
        variants: variantRows
          .filter((v) => v.productId === p.id)
          .map((v) => ({
            id: v.id,
            label: v.label,
            unitType: v.unitType,
            pricePiasters: v.pricePiasters,
            finalPricePiasters: getVariantNetPrice(v, now),
            discountType: v.discountType,
            discountValue: v.discountValue,
            discountEndsAt: v.discountEndsAt,
            isAvailable: p.isAvailable && v.isAvailable,
          })),
      })),
    });
  },
);

catalogRouter.get("/products/featured", async (_req, res) => {
  res.json({ products: await listFeaturedProducts() });
});

catalogRouter.get("/products/search", validate({ query: globalSearchQuery }), async (req, res) => {
  const query = req.validatedQuery as z.infer<typeof globalSearchQuery>;
  const conds = [
    eq(stores.isApproved, true),
    eq(products.isArchived, false),
    eq(products.isAvailable, true),
    ilike(products.name, `%${query.q}%`),
  ];
  if (query.categoryId) conds.push(eq(stores.categoryId, query.categoryId));

  const rows = await db
    .select({ product: products, store: stores })
    .from(products)
    .innerJoin(stores, eq(products.storeId, stores.id))
    .where(and(...conds))
    .limit(40);

  const prodIds = rows.map((r) => r.product.id);
  const variants =
    prodIds.length > 0
      ? await db
          .select()
          .from(productVariants)
          .where(
            and(
              inArray(productVariants.productId, prodIds),
              eq(productVariants.isArchived, false),
              eq(productVariants.isAvailable, true),
            ),
          )
          .orderBy(asc(productVariants.sortOrder), asc(productVariants.id))
      : [];
  const images =
    prodIds.length > 0
      ? await db
          .select()
          .from(productImages)
          .where(inArray(productImages.productId, prodIds))
          .orderBy(asc(productImages.sortOrder), asc(productImages.id))
      : [];

  const firstVariantByProd = new Map<number, (typeof variants)[number]>();
  for (const v of variants) {
    if (!firstVariantByProd.has(v.productId)) firstVariantByProd.set(v.productId, v);
  }
  const firstImageByProd = new Map<number, string>();
  for (const img of images) {
    if (!firstImageByProd.has(img.productId)) firstImageByProd.set(img.productId, img.imageUrl);
  }

  const now = new Date();
  res.json({
    results: rows.map((r) => {
      const v = firstVariantByProd.get(r.product.id);
      return {
        productId: r.product.id,
        name: r.product.name,
        storeId: r.store.id,
        storeName: r.store.name,
        categoryId: r.store.categoryId,
        imageUrl: firstImageByProd.get(r.product.id) ?? null,
        variantLabel: v?.label ?? null,
        pricePiasters: v?.pricePiasters ?? null,
        startingPricePiasters: v ? getVariantNetPrice(v, now) : null,
      };
    }),
  });
});

// One product, for a product page or a deep link: every image, every variant at the price the
// customer pays, whether it can be ordered, and the store it comes from. Public, like the rest of
// the catalogue.
catalogRouter.get("/products/:id", validate({ params: customerIdParam }), async (req, res) => {
  const productId = Number(req.params.id);
  const now = new Date();

  const [row] = await db
    .select({ product: products, store: stores })
    .from(products)
    .innerJoin(stores, eq(products.storeId, stores.id))
    .where(
      and(eq(products.id, productId), eq(products.isArchived, false), eq(stores.isApproved, true)),
    );
  if (!row) throw notFound("Product not found");

  const [settings, openMap, variants, images] = await Promise.all([
    getPlatformSettingsRow(),
    computeStoreOpenMap(db, [row.store], now),
    db
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.productId, productId), eq(productVariants.isArchived, false)))
      .orderBy(asc(productVariants.sortOrder)),
    db
      .select()
      .from(productImages)
      .where(eq(productImages.productId, productId))
      .orderBy(asc(productImages.sortOrder)),
  ]);

  const product = row.product;
  res.json({
    product: {
      id: product.id,
      subCategoryId: product.subCategoryId,
      masterProductId: product.masterProductId,
      name: product.name,
      description: product.description,
      unitType: product.unitType,
      barcode: product.barcode,
      isAvailable: product.isAvailable,
      maxQtyPerOrder: product.maxQtyPerOrder,
      images: images.map((img) => img.imageUrl),
      variants: variants.map((v) => ({
        id: v.id,
        label: v.label,
        unitType: v.unitType,
        pricePiasters: v.pricePiasters,
        finalPricePiasters: getVariantNetPrice(v, now),
        discountType: v.discountType,
        discountValue: v.discountValue,
        discountEndsAt: v.discountEndsAt,
        isAvailable: product.isAvailable && v.isAvailable,
      })),
    },
    store: {
      id: row.store.id,
      name: row.store.name,
      isOpen: openMap.get(row.store.id) ?? false,
      // The estimate a one-store order from here gets at checkout.
      estimatedDeliveryMinutes: computeEstimatedDeliveryMinutes(
        1,
        settings.baseDeliveryMinutes,
        settings.extraStopDeliveryMinutes,
      ),
    },
  });
});

// One store, for its own page: the phone, the address and the week's working hours, which the app
// has never been given, next to the open state and the delivery estimate.
catalogRouter.get("/stores/:id", validate({ params: customerIdParam }), async (req, res) => {
  const storeId = Number(req.params.id);
  const now = new Date();

  const [row] = await db
    .select({ store: stores, category: storeCategories })
    .from(stores)
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(
      and(
        eq(stores.id, storeId),
        eq(stores.isApproved, true),
        eq(storeCategories.isActive, true),
      ),
    );
  if (!row) throw notFound("Store not found");

  const [settings, openMap, hours] = await Promise.all([
    getPlatformSettingsRow(),
    computeStoreOpenMap(db, [row.store], now),
    // The same rows the store side writes and the open check reads, so the customer's week and the
    // platform's open state can never disagree.
    db
      .select()
      .from(storeWorkingHours)
      .where(eq(storeWorkingHours.storeId, storeId))
      .orderBy(asc(storeWorkingHours.dayOfWeek)),
  ]);

  res.json({
    store: {
      id: row.store.id,
      name: row.store.name,
      logoUrl: row.store.logoUrl,
      coverUrl: row.store.coverUrl,
      categoryId: row.category.id,
      categoryNameAr: row.category.nameAr,
      phone: row.store.phone,
      addressText: row.store.addressText,
      isOpen: openMap.get(row.store.id) ?? false,
      estimatedDeliveryMinutes: computeEstimatedDeliveryMinutes(
        1,
        settings.baseDeliveryMinutes,
        settings.extraStopDeliveryMinutes,
      ),
      ratingAvg: row.store.ratingAvg,
      ratingCount: row.store.ratingCount,
      // Empty when the store has recorded no hours at all; isOpen above is then the platform's own
      // default for an unscheduled store, which is open unless it was forced closed.
      workingHours: hours.map((h) => ({
        dayOfWeek: h.dayOfWeek,
        openTime: h.openTime,
        closeTime: h.closeTime,
        isClosedDay: h.isClosedDay,
      })),
    },
  });
});
