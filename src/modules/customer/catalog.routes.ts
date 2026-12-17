import { and, asc, desc, eq, ilike, inArray, or } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import {
  productImages,
  products,
  productVariants,
  storeCategories,
  stores,
  storeSubCategories,
} from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getVariantNetPrice } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";
import { notFound } from "../../utils/errors.ts";
import {
  customerIdParam,
  globalSearchQuery,
  listStoresQuery,
  storeProductsQuery,
} from "./customer.schema.ts";

export const catalogRouter = Router();

catalogRouter.get("/categories", async (_req, res) => {
  const categories = await db
    .select()
    .from(storeCategories)
    .where(eq(storeCategories.isActive, true))
    .orderBy(asc(storeCategories.sortOrder), asc(storeCategories.id));
  res.json({ categories });
});

// Store listing (delivery fees deliberately excluded)
catalogRouter.get("/stores", validate({ query: listStoresQuery }), async (req, res) => {
  const query = req.validatedQuery as z.infer<typeof listStoresQuery>;
  const conditions = [eq(stores.isApproved, true), eq(storeCategories.isActive, true)];
  if (query.categoryId) conditions.push(eq(stores.categoryId, query.categoryId));
  if (query.search) conditions.push(ilike(stores.name, `%${query.search}%`));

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

  let result = rows.map((r) => ({
    id: r.store.id,
    name: r.store.name,
    logoUrl: r.store.logoUrl,
    addressText: r.store.addressText,
    categoryId: r.category.id,
    categoryNameAr: r.category.nameAr,
    isOpen: openMap.get(r.store.id) ?? false,
    ratingAvg: r.store.ratingAvg,
    ratingCount: r.store.ratingCount,
  }));

  if (query.openOnly) {
    result = result.filter((s) => s.isOpen);
  }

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
      prodConds.push(
        or(ilike(products.name, `%${query.search}%`), eq(products.barcode, query.search))!,
      );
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

catalogRouter.get("/products/search", validate({ query: globalSearchQuery }), async (req, res) => {
  const query = req.validatedQuery as z.infer<typeof globalSearchQuery>;
  const conds = [
    eq(stores.isApproved, true),
    eq(products.isArchived, false),
    eq(products.isAvailable, true),
    or(ilike(products.name, `%${query.q}%`), eq(products.barcode, query.q))!,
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
      : [];

  const firstVariantByProd = new Map<number, (typeof variants)[number]>();
  for (const v of variants) {
    if (!firstVariantByProd.has(v.productId)) firstVariantByProd.set(v.productId, v);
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
        startingPricePiasters: v ? getVariantNetPrice(v, now) : null,
      };
    }),
  });
});
