import { and, asc, desc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  MASTER_PRODUCT_SOURCES,
  MASTER_PRODUCT_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db, type DbTransaction } from "../../db/index.ts";
import {
  masterProducts,
  masterProductVariants,
  productImages,
  products,
  productVariants,
  stores,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  approveMasterBody,
  importMasterBody,
  masterProductBody,
  promoteMasterBody,
} from "./admin.schema.ts";

export const adminCatalogRouter = Router();

async function insertMasterVariants(
  tx: DbTransaction,
  masterProductId: number,
  variants: Array<{ label: string; unitType: string }>,
) {
  if (variants.length === 0) {
    return [];
  }
  return tx
    .insert(masterProductVariants)
    .values(
      variants.map((v, idx) => ({
        masterProductId,
        label: v.label,
        unitType: v.unitType,
        sortOrder: idx,
      })),
    )
    .returning();
}

adminCatalogRouter.get("/master-products", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const rows = status
    ? await db
        .select()
        .from(masterProducts)
        .where(eq(masterProducts.status, status))
        .orderBy(desc(masterProducts.id))
    : await db.select().from(masterProducts).orderBy(desc(masterProducts.id)).limit(100);
  res.json({ masterProducts: rows });
});

adminCatalogRouter.post(
  "/master-products",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: masterProductBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof masterProductBody>;
    const created = await db.transaction(async (tx) => {
      const [mp] = await tx
        .insert(masterProducts)
        .values({
          categoryId: body.categoryId,
          barcode: body.barcode ?? null,
          nameAr: body.nameAr,
          nameEn: body.nameEn ?? null,
          brand: body.brand ?? null,
          description: body.description ?? null,
          unitType: body.unitType,
          imageUrl: body.imageUrl ?? null,
          source: MASTER_PRODUCT_SOURCES.ADMIN,
          status: MASTER_PRODUCT_STATUSES.APPROVED,
        })
        .returning();

      await insertMasterVariants(tx, mp.id, body.variants);
      return mp;
    });
    res.status(201).json({ masterProduct: created });
  },
);

adminCatalogRouter.post(
  "/master-products/:id/approve",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: approveMasterBody }),
  async (req, res) => {
    const { nameAr } = req.body as z.infer<typeof approveMasterBody>;
    const [updated] = await db
      .update(masterProducts)
      .set({
        status: MASTER_PRODUCT_STATUSES.APPROVED,
        ...(nameAr ? { nameAr } : {}),
        updatedAt: new Date(),
      })
      .where(eq(masterProducts.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Master product not found");
    res.json({ masterProduct: updated });
  },
);

adminCatalogRouter.post(
  "/master-products/import",
  requireRoles(USER_ROLES.ADMIN),
  validate({ body: importMasterBody }),
  async (req, res) => {
    const { items } = req.body as z.infer<typeof importMasterBody>;
    let imported = 0;
    for (const item of items) {
      const resRows = await db
        .insert(masterProducts)
        .values({
          categoryId: item.categoryId,
          barcode: item.barcode ?? null,
          nameAr: item.nameAr,
          nameEn: item.nameEn ?? null,
          brand: item.brand ?? null,
          unitType: item.unitType,
          source: MASTER_PRODUCT_SOURCES.CSV_IMPORT,
          status: MASTER_PRODUCT_STATUSES.APPROVED,
        })
        .onConflictDoNothing({ target: masterProducts.barcode })
        .returning();
      if (resRows.length > 0) imported += 1;
    }
    res.status(201).json({ imported });
  },
);

adminCatalogRouter.post(
  "/products/:id/promote-to-master",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: promoteMasterBody }),
  async (req, res) => {
    const productId = Number(req.params.id);
    const body = (req.body ?? {}) as { nameAr?: string; barcode?: string | null };

    const promoted = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ product: products, store: stores })
        .from(products)
        .innerJoin(stores, eq(products.storeId, stores.id))
        .where(eq(products.id, productId));
      if (!row) throw notFound("Product not found");

      if (row.product.masterProductId !== null) {
        const [existingMaster] = await tx
          .select()
          .from(masterProducts)
          .where(eq(masterProducts.id, row.product.masterProductId));
        return { masterProduct: existingMaster, alreadyLinked: true };
      }

      const [firstImg] = await tx
        .select()
        .from(productImages)
        .where(eq(productImages.productId, productId))
        .orderBy(asc(productImages.sortOrder))
        .limit(1);

      const variants = await tx
        .select()
        .from(productVariants)
        .where(and(eq(productVariants.productId, productId), eq(productVariants.isArchived, false)))
        .orderBy(asc(productVariants.sortOrder));

      const [mp] = await tx
        .insert(masterProducts)
        .values({
          categoryId: row.store.categoryId,
          barcode: body.barcode ?? row.product.barcode ?? null,
          nameAr: body.nameAr ?? row.product.name,
          description: row.product.description,
          unitType: row.product.unitType,
          imageUrl: firstImg?.imageUrl ?? null,
          source: MASTER_PRODUCT_SOURCES.ADMIN,
          status: MASTER_PRODUCT_STATUSES.APPROVED,
          submittedByStoreId: row.store.id,
        })
        .returning();

      const insertedMasterVariants = await insertMasterVariants(tx, mp.id, variants);

      await tx
        .update(products)
        .set({ masterProductId: mp.id, barcode: mp.barcode, updatedAt: new Date() })
        .where(eq(products.id, productId));

      for (let i = 0; i < variants.length && i < insertedMasterVariants.length; i++) {
        await tx
          .update(productVariants)
          .set({ masterVariantId: insertedMasterVariants[i].id })
          .where(eq(productVariants.id, variants[i].id));
      }

      return { masterProduct: mp, variants: insertedMasterVariants, alreadyLinked: false };
    });

    res.status(201).json(promoted);
  },
);
