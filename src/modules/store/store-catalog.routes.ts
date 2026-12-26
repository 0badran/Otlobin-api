import { and, asc, desc, eq, ilike, inArray } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  MASTER_PRODUCT_SOURCES,
  MASTER_PRODUCT_STATUSES,
  UNIT_TYPES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  masterProducts,
  masterProductVariants,
  productImages,
  products,
  productVariants,
  stores,
  storeSubCategories,
} from "../../db/schema/index.ts";
import { imageUpload } from "../../middlewares/upload.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { saveCompressedImage, uploadedFileExists } from "../../services/image.service.ts";
import { lookupBarcodeOnOpenFoodFacts } from "../../services/openfoodfacts.service.ts";
import { notifyAdminsMasterProductDraft } from "../../services/notification.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import { normalizeDigits } from "../../utils/digits.ts";
import {
  createProductBody,
  getStoreId,
  masterSearchQuery,
  storeIdParam,
  updateProductBody,
  updateVariantBody,
} from "./store.schema.ts";

export const storeCatalogRouter = Router();

function stripProductCommission<T extends { commissionBpsOverride: number | null }>(product: T) {
  const { commissionBpsOverride: _commission, ...safeProduct } = product;
  return safeProduct;
}

interface CategoryWarning {
  code: "CATEGORY_MISMATCH";
  message: string;
  masterCategoryId: number;
  storeCategoryId: number;
}

/**
 * A store may sell outside its own category: a bakery selling sweets is a real shop. The admin
 * settles the category when the entry is reviewed, so this only warns and never blocks.
 */
function buildCategoryWarning(
  masterCategoryId: number,
  storeCategoryId: number,
): CategoryWarning | null {
  if (masterCategoryId === storeCategoryId) {
    return null;
  }
  return {
    code: "CATEGORY_MISMATCH",
    message: "This product is not in your store category. You can still add it.",
    masterCategoryId,
    storeCategoryId,
  };
}

function normalizeArabicText(text: string): string {
  return text
    .trim()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .replace(/^ال(?=\S{2,})/, "");
}

async function matchStoreSubCategory(
  storeId: number,
  categoryLabels: string[],
): Promise<{ id: number; name: string } | null> {
  if (categoryLabels.length === 0) return null;

  const subCategories = await db
    .select({ id: storeSubCategories.id, name: storeSubCategories.name })
    .from(storeSubCategories)
    .where(and(eq(storeSubCategories.storeId, storeId), eq(storeSubCategories.isActive, true)))
    .orderBy(asc(storeSubCategories.sortOrder));

  if (subCategories.length === 0) return null;

  const normalizedSubs = subCategories.map((sub) => ({
    ...sub,
    norm: normalizeArabicText(sub.name),
  }));

  // Most specific category first.
  const prioritizedLabels = [...categoryLabels].reverse().map(normalizeArabicText).filter(Boolean);

  for (const normCat of prioritizedLabels) {
    const exact = normalizedSubs.find((sub) => sub.norm === normCat);
    if (exact) return { id: exact.id, name: exact.name };
  }

  for (const normCat of prioritizedLabels) {
    if (normCat.length < 3) continue;
    const partial = normalizedSubs.find(
      (sub) => sub.norm.length >= 3 && (sub.norm.includes(normCat) || normCat.includes(sub.norm)),
    );
    if (partial) return { id: partial.id, name: partial.name };
  }

  return null;
}

// Route 1: Scan Barcode -> Store product -> Master catalog -> Open Food Facts
storeCatalogRouter.get("/catalog/barcode/:barcode", async (req, res) => {
  const storeId = getStoreId(req);
  const barcode = normalizeDigits(req.params.barcode.trim());

  const [store] = await db.select().from(stores).where(eq(stores.id, storeId));
  if (!store) throw notFound("Store not found");

  const [existingStoreProduct] = await db
    .select()
    .from(products)
    .where(and(eq(products.storeId, storeId), eq(products.barcode, barcode), eq(products.isArchived, false)));

  if (existingStoreProduct) {
    const variants = await db
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.productId, existingStoreProduct.id), eq(productVariants.isArchived, false)));
    res.json({ source: "store_existing", product: existingStoreProduct, variants });
    return;
  }

  const [master] = await db.select().from(masterProducts).where(eq(masterProducts.barcode, barcode));
  if (master) {
    const variants = await db
      .select()
      .from(masterProductVariants)
      .where(eq(masterProductVariants.masterProductId, master.id))
      .orderBy(asc(masterProductVariants.sortOrder));
    res.json({
      source: "master_catalog",
      masterProduct: master,
      variants,
      canLink: master.status === MASTER_PRODUCT_STATUSES.APPROVED,
      categoryWarning: buildCategoryWarning(master.categoryId, store.categoryId),
    });
    return;
  }

  const offMatch = await lookupBarcodeOnOpenFoodFacts(barcode);
  if (!offMatch) {
    res.json({
      source: "not_found",
      barcode,
      message: "Barcode not found; proceed with custom product creation",
    });
    return;
  }

  const matchedSubCategory = await matchStoreSubCategory(storeId, offMatch.categoryLabels);

  // Open Food Facts can return a product with photo/category/brand (or only a non-Arabic name).
  // Do not create a master draft without an Arabic name; return the partial data so the store can prefill a custom product.
  if (!offMatch.name) {
    res.json({
      source: "not_found",
      barcode,
      message: "Barcode found without an Arabic product name; proceed with custom product creation",
      partialMatch: {
        imageUrl: offMatch.localImageUrl,
        description: offMatch.description,
        categoryLabel: offMatch.categoryLabel,
        suggestedSubCategoryId: matchedSubCategory?.id ?? null,
        suggestedSubCategory: matchedSubCategory,
        brand: offMatch.brand,
        suggestedVariantLabel: offMatch.quantityLabel,
      },
    });
    return;
  }

  const [createdDraft] = await db
    .insert(masterProducts)
    .values({
      categoryId: store.categoryId,
      barcode,
      name: offMatch.name,
      brand: offMatch.brand,
      description: offMatch.description,
      unitType: UNIT_TYPES.PACK,
      imageUrl: offMatch.localImageUrl,
      source: MASTER_PRODUCT_SOURCES.OPEN_FOOD_FACTS,
      status: MASTER_PRODUCT_STATUSES.PENDING_REVIEW,
      submittedByStoreId: storeId,
    })
    .onConflictDoNothing({ target: masterProducts.barcode })
    .returning();

  const [draft] = createdDraft
    ? [createdDraft]
    : await db.select().from(masterProducts).where(eq(masterProducts.barcode, barcode));

  // Only a draft this scan created is news. The next store to scan the same barcode would
  // otherwise send the admin the same draft again.
  if (createdDraft) {
    await notifyAdminsMasterProductDraft({
      masterProductId: createdDraft.id,
      name: createdDraft.name,
      barcode: createdDraft.barcode,
      storeId,
      storeName: store.name,
    });
  }

  res.json({
    source: "open_food_facts",
    masterProduct: draft,
    suggestedVariantLabel: offMatch.quantityLabel ?? "قطعة",
    categoryLabel: offMatch.categoryLabel,
    suggestedSubCategoryId: matchedSubCategory?.id ?? null,
    suggestedSubCategory: matchedSubCategory,
    canLink: false,
    categoryWarning: null,
  });
});

// Route 2: Search Master Catalog
storeCatalogRouter.get(
  "/catalog/master",
  validate({ query: masterSearchQuery }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof masterSearchQuery>;
    const conds = [eq(masterProducts.status, MASTER_PRODUCT_STATUSES.APPROVED)];
    if (query.categoryId) conds.push(eq(masterProducts.categoryId, query.categoryId));
    if (query.q) conds.push(ilike(masterProducts.name, `%${query.q}%`));

    const rows = await db.select().from(masterProducts).where(and(...conds)).limit(30);
    const ids = rows.map((r) => r.id);
    const variants =
      ids.length > 0
        ? await db
            .select()
            .from(masterProductVariants)
            .where(inArray(masterProductVariants.masterProductId, ids))
            .orderBy(asc(masterProductVariants.sortOrder))
        : [];

    res.json({
      items: rows.map((r) => ({
        ...r,
        variants: variants.filter((v) => v.masterProductId === r.id),
      })),
    });
  },
);

storeCatalogRouter.get("/products", async (req, res) => {
  const storeId = getStoreId(req);
  const rows = await db
    .select()
    .from(products)
    .where(and(eq(products.storeId, storeId), eq(products.isArchived, false)))
    .orderBy(desc(products.id));

  const prodIds = rows.map((r) => r.id);
  const variants =
    prodIds.length > 0
      ? await db
          .select()
          .from(productVariants)
          .where(and(inArray(productVariants.productId, prodIds), eq(productVariants.isArchived, false)))
      : [];
  const images =
    prodIds.length > 0
      ? await db.select().from(productImages).where(inArray(productImages.productId, prodIds))
      : [];

  res.json({
    products: rows.map((p) => ({
      ...stripProductCommission(p),
      variants: variants.filter((v) => v.productId === p.id),
      images: images.filter((i) => i.productId === p.id),
    })),
  });
});

storeCatalogRouter.post("/products", validate({ body: createProductBody }), async (req, res) => {
  const storeId = getStoreId(req);
  const body = req.body as z.infer<typeof createProductBody>;

  const [store] = await db.select().from(stores).where(eq(stores.id, storeId));
  if (!store) throw notFound("Store not found");

  let validatedExistingImageUrl: string | null = null;
  if (!body.masterProductId && body.existingImageUrl) {
    const exists = await uploadedFileExists(body.existingImageUrl);
    if (!exists) {
      throw badRequest("Existing product image not found", "IMAGE_NOT_FOUND");
    }
    validatedExistingImageUrl = body.existingImageUrl;
  }

  const result = await db.transaction(async (tx) => {
    let resolvedName = body.name;
    let resolvedBarcode = body.barcode || null;
    let masterImageUrl: string | null = null;
    let masterCategoryId: number | null = null;

    if (body.masterProductId) {
      const [master] = await tx
        .select()
        .from(masterProducts)
        .where(eq(masterProducts.id, body.masterProductId));
      if (!master) throw badRequest("Master product not found", "MASTER_PRODUCT_NOT_FOUND");
      if (master.status !== MASTER_PRODUCT_STATUSES.APPROVED) {
        throw conflict(
          "This catalogue entry is not approved yet and cannot be linked",
          "MASTER_PRODUCT_NOT_APPROVED",
          { status: master.status },
        );
      }
      resolvedName = master.name;
      resolvedBarcode = master.barcode || resolvedBarcode;
      masterImageUrl = master.imageUrl;
      masterCategoryId = master.categoryId;
    }

    if (resolvedBarcode) {
      const [existingByBarcode] = await tx
        .select()
        .from(products)
        .where(
          and(
            eq(products.storeId, storeId),
            eq(products.barcode, resolvedBarcode),
            eq(products.isArchived, false),
          ),
        );

      if (existingByBarcode) {
        const existingVariants = await tx
          .select()
          .from(productVariants)
          .where(
            and(
              eq(productVariants.productId, existingByBarcode.id),
              eq(productVariants.isArchived, false),
            ),
          );
        throw conflict(
          "يوجد منتج بنفس الباركود بالفعل في متجرك",
          "PRODUCT_BARCODE_ALREADY_EXISTS",
          {
            product: stripProductCommission(existingByBarcode),
            variants: existingVariants,
          },
        );
      }
    }

    const [created] = await tx
      .insert(products)
      .values({
        storeId,
        subCategoryId: body.subCategoryId ?? null,
        masterProductId: body.masterProductId ?? null,
        name: resolvedName,
        description: body.description ?? null,
        unitType: body.unitType,
        barcode: resolvedBarcode,
        isAvailable: body.isAvailable,
        maxQtyPerOrder: body.maxQtyPerOrder ?? null,
      })
      .returning();

    const insertedVariants = await tx
      .insert(productVariants)
      .values(
        body.variants.map((v, idx) => ({
          productId: created.id,
          masterVariantId: v.masterVariantId ?? null,
          label: v.label,
          unitType: v.unitType,
          pricePiasters: v.pricePiasters,
          discountType: v.discountType,
          discountValue: v.discountValue,
          discountEndsAt: v.discountEndsAt ?? null,
          isAvailable: v.isAvailable,
          sortOrder: idx,
        })),
      )
      .returning();

    const initialImageUrl = masterImageUrl ?? validatedExistingImageUrl;
    if (initialImageUrl) {
      await tx.insert(productImages).values({
        productId: created.id,
        imageUrl: initialImageUrl,
        sortOrder: 0,
      });
    }

    return { product: created, variants: insertedVariants, masterCategoryId };
  });

  const { masterCategoryId, product: createdProduct, ...rest } = result;
  res.status(201).json({
    ...rest,
    product: stripProductCommission(createdProduct),
    categoryWarning:
      masterCategoryId === null ? null : buildCategoryWarning(masterCategoryId, store.categoryId),
  });
});

storeCatalogRouter.post(
  "/products/:id/images",
  validate({ params: storeIdParam }),
  imageUpload.array("images", 5),
  async (req, res) => {
    const storeId = getStoreId(req);
    const productId = Number(req.params.id);

    const [product] = await db
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.storeId, storeId), eq(products.isArchived, false)));
    if (!product) throw notFound("Product not found");

    const files = (req.files as Express.Multer.File[]) ?? [];
    if (files.length === 0) throw badRequest("At least one image file is required", "NO_IMAGES");

    const urls: string[] = [];
    for (const f of files) {
      urls.push(await saveCompressedImage(f.buffer, "products"));
    }

    const saved = await db
      .insert(productImages)
      .values(urls.map((url, idx) => ({ productId, imageUrl: url, sortOrder: idx })))
      .returning();

    res.status(201).json({ images: saved });
  },
);

storeCatalogRouter.patch(
  "/products/:id",
  validate({ params: storeIdParam, body: updateProductBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const productId = Number(req.params.id);
    const body = req.body as z.infer<typeof updateProductBody>;

    const [existing] = await db
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.storeId, storeId), eq(products.isArchived, false)));
    if (!existing) throw notFound("Product not found");

    const safeBody = existing.masterProductId !== null ? { ...body, name: undefined } : body;
    const [updated] = await db
      .update(products)
      .set({ ...safeBody, updatedAt: new Date() })
      .where(eq(products.id, productId))
      .returning();

    res.json({ product: stripProductCommission(updated) });
  },
);

storeCatalogRouter.patch(
  "/products/:id/availability",
  validate({ params: storeIdParam, body: z.object({ isAvailable: z.boolean() }) }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const productId = Number(req.params.id);
    const { isAvailable } = req.body as { isAvailable: boolean };

    const [updated] = await db
      .update(products)
      .set({ isAvailable, updatedAt: new Date() })
      .where(and(eq(products.id, productId), eq(products.storeId, storeId), eq(products.isArchived, false)))
      .returning();
    if (!updated) throw notFound("Product not found");
    res.json({ product: stripProductCommission(updated) });
  },
);

storeCatalogRouter.patch(
  "/variants/:id",
  validate({ params: storeIdParam, body: updateVariantBody }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const variantId = Number(req.params.id);
    const body = req.body as z.infer<typeof updateVariantBody>;

    const [row] = await db
      .select({ variant: productVariants, product: products })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(productVariants.id, variantId), eq(products.storeId, storeId)));
    if (!row) throw notFound("Variant not found");

    const [updated] = await db
      .update(productVariants)
      .set(body)
      .where(eq(productVariants.id, variantId))
      .returning();
    res.json({ variant: updated });
  },
);

storeCatalogRouter.get("/products/archived", async (req, res) => {
  const storeId = getStoreId(req);
  const rows = await db
    .select()
    .from(products)
    .where(and(eq(products.storeId, storeId), eq(products.isArchived, true)))
    .orderBy(desc(products.updatedAt));

  const prodIds = rows.map((r) => r.id);
  const variants =
    prodIds.length > 0
      ? await db.select().from(productVariants).where(inArray(productVariants.productId, prodIds))
      : [];
  const images =
    prodIds.length > 0
      ? await db.select().from(productImages).where(inArray(productImages.productId, prodIds))
      : [];

  res.json({
    products: rows.map((p) => ({
      ...stripProductCommission(p),
      variants: variants.filter((v) => v.productId === p.id),
      images: images.filter((i) => i.productId === p.id),
    })),
  });
});

/**
 * Archiving used to be a dead end. A restored product comes back paused unless the store says
 * otherwise, so putting a product back on the shelf stays a separate, deliberate action.
 */
storeCatalogRouter.post(
  "/products/:id/restore",
  validate({ params: storeIdParam, body: z.object({ isAvailable: z.boolean().optional() }).default({}) }),
  async (req, res) => {
    const storeId = getStoreId(req);
    const productId = Number(req.params.id);
    const { isAvailable } = req.body as { isAvailable?: boolean };

    const [restored] = await db
      .update(products)
      .set({
        isArchived: false,
        isAvailable: isAvailable ?? false,
        archivedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(products.id, productId), eq(products.storeId, storeId), eq(products.isArchived, true)),
      )
      .returning();
    if (!restored) throw notFound("Archived product not found", "ARCHIVED_PRODUCT_NOT_FOUND");

    res.json({ product: stripProductCommission(restored) });
  },
);

/**
 * Archiving starts the retention clock: the product is kept for the platform's retention window and
 * then removed for good. Archiving twice does not restart the clock.
 */
storeCatalogRouter.delete("/products/:id", validate({ params: storeIdParam }), async (req, res) => {
  const storeId = getStoreId(req);
  const productId = Number(req.params.id);

  const [existing] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.storeId, storeId)));
  if (!existing) throw notFound("Product not found");

  const [archived] = await db
    .update(products)
    .set({
      isArchived: true,
      isAvailable: false,
      archivedAt: existing.archivedAt ?? new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(products.id, productId), eq(products.storeId, storeId)))
    .returning();
  if (!archived) throw notFound("Product not found");
  res.json({ message: "Product archived", archivedAt: archived.archivedAt });
});
