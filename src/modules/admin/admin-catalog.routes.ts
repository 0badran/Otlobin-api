import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import {
  MASTER_PRODUCT_SOURCES,
  MASTER_PRODUCT_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db, type DbTransaction } from "../../db/index.ts";
import {
  masterProductReviewEdits,
  masterProducts,
  masterProductVariants,
  productImages,
  products,
  productVariants,
  stores,
  type MasterProductChange,
} from "../../db/schema/index.ts";
import { requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  notifyStoreMasterProductApproved,
  notifyStoreMasterProductRejected,
} from "../../services/notification.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import {
  adminIdParam,
  approveMasterBody,
  importMasterBody,
  masterProductBody,
  mergeMasterBody,
  productFeaturedBody,
  rejectMasterBody,
  patchMasterBody,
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

/**
 * The review queue. A notification is not a filing system: drafts wait here, oldest first, with the
 * store that submitted them, so nothing is only findable from a push that has already scrolled away.
 */
adminCatalogRouter.get("/master-products/drafts", async (_req, res) => {
  const rows = await db
    .select({ master: masterProducts, storeName: stores.name })
    .from(masterProducts)
    .leftJoin(stores, eq(masterProducts.submittedByStoreId, stores.id))
    .where(eq(masterProducts.status, MASTER_PRODUCT_STATUSES.PENDING_REVIEW))
    .orderBy(asc(masterProducts.createdAt));

  res.json({
    count: rows.length,
    drafts: rows.map((row) => ({ ...row.master, storeName: row.storeName ?? null })),
  });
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
    const masterProductId = Number(req.params.id);

    const [updated] = await db
      .update(masterProducts)
      .set({
        status: MASTER_PRODUCT_STATUSES.APPROVED,
        ...(nameAr ? { nameAr } : {}),
        // The refusal is history once the entry is accepted, so it stops reading as current.
        rejectionReason: null,
        rejectedByUserId: null,
        rejectedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(masterProducts.id, masterProductId))
      .returning();
    if (!updated) throw notFound("Master product not found");

    // Whatever the admin changed while reviewing travels with the approval, so the store that
    // submitted the draft learns what it is now selling under.
    const pendingEdits = await db
      .select()
      .from(masterProductReviewEdits)
      .where(
        and(
          eq(masterProductReviewEdits.masterProductId, masterProductId),
          isNull(masterProductReviewEdits.notifiedAt),
        ),
      );

    const changes: MasterProductChange[] = pendingEdits.flatMap((row) => row.changes);
    let notifiedStoreId: number | null = null;
    if (changes.length > 0 && updated.submittedByStoreId !== null) {
      await notifyStoreMasterProductApproved({
        masterProductId,
        nameAr: updated.nameAr,
        storeId: updated.submittedByStoreId,
        changes,
      });
      notifiedStoreId = updated.submittedByStoreId;
      await db
        .update(masterProductReviewEdits)
        .set({ notifiedAt: new Date() })
        .where(
          inArray(
            masterProductReviewEdits.id,
            pendingEdits.map((row) => row.id),
          ),
        );
    }

    res.json({ masterProduct: updated, notifiedStoreId, changes });
  },
);

/**
 * Editing stays open on an approved entry: a wrong name or a wrong category is a data problem, not
 * a reason to take the entry out of the catalogue. A draft records its changes so the approval can
 * carry them to the store.
 */
adminCatalogRouter.patch(
  "/master-products/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: patchMasterBody }),
  async (req, res) => {
    const masterProductId = Number(req.params.id);
    const body = req.body as z.infer<typeof patchMasterBody>;

    const [existing] = await db
      .select()
      .from(masterProducts)
      .where(eq(masterProducts.id, masterProductId));
    if (!existing) throw notFound("Master product not found");

    const changes: MasterProductChange[] = [];
    const patch: Partial<typeof masterProducts.$inferInsert> = {};

    function record(field: keyof typeof masterProducts.$inferSelect, value: string | number | null) {
      const before = existing[field];
      if (before === value) {
        return;
      }
      changes.push({
        field: String(field),
        from: before === null || before === undefined ? null : String(before),
        to: value === null ? null : String(value),
      });
      Object.assign(patch, { [field]: value });
    }

    if (body.nameAr !== undefined) record("nameAr", body.nameAr);
    if (body.nameEn !== undefined) record("nameEn", body.nameEn ?? null);
    if (body.brand !== undefined) record("brand", body.brand ?? null);
    if (body.description !== undefined) record("description", body.description ?? null);
    if (body.unitType !== undefined) record("unitType", body.unitType);
    if (body.imageUrl !== undefined) record("imageUrl", body.imageUrl ?? null);
    if (body.barcode !== undefined) record("barcode", body.barcode ?? null);
    if (body.categoryId !== undefined) record("categoryId", body.categoryId);

    if (changes.length === 0) {
      res.json({ masterProduct: existing, changes: [] });
      return;
    }

    const [updated] = await db
      .update(masterProducts)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(masterProducts.id, masterProductId))
      .returning();

    if (existing.status === MASTER_PRODUCT_STATUSES.PENDING_REVIEW) {
      await db.insert(masterProductReviewEdits).values({
        masterProductId,
        editedByUserId: req.user?.id ?? null,
        changes,
      });
    }

    res.json({ masterProduct: updated, changes });
  },
);

/**
 * A draft nothing can reject is a draft that stays forever, which is how the queue filled up with
 * entries no store could link to. A rejected entry keeps serving the stores already linked to it;
 * it only stops being offered for new links.
 */
adminCatalogRouter.post(
  "/master-products/:id/reject",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: rejectMasterBody }),
  async (req, res) => {
    const { reason } = req.body as z.infer<typeof rejectMasterBody>;

    const rejectedAt = new Date();
    const [updated] = await db
      .update(masterProducts)
      .set({
        status: MASTER_PRODUCT_STATUSES.REJECTED,
        rejectionReason: reason,
        rejectedByUserId: req.user?.id ?? null,
        rejectedAt,
        updatedAt: rejectedAt,
      })
      .where(eq(masterProducts.id, Number(req.params.id)))
      .returning();
    if (!updated) throw notFound("Master product not found");

    // The store submitted this entry and is waiting on it. A rejection it never hears about is a
    // product it will scan again next week.
    let notifiedStoreId: number | null = null;
    if (updated.submittedByStoreId !== null) {
      await notifyStoreMasterProductRejected({
        masterProductId: updated.id,
        nameAr: updated.nameAr,
        storeId: updated.submittedByStoreId,
        reason,
      });
      notifiedStoreId = updated.submittedByStoreId;
    }

    res.json({ masterProduct: updated, reason, notifiedStoreId });
  },
);

/**
 * Deleting an entry that stores sell under would leave their products pointing at nothing. Editing
 * stays open; deleting waits until the last link is gone.
 */
adminCatalogRouter.delete(
  "/master-products/:id",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam }),
  async (req, res) => {
    const masterProductId = Number(req.params.id);

    const [existing] = await db
      .select()
      .from(masterProducts)
      .where(eq(masterProducts.id, masterProductId));
    if (!existing) throw notFound("Master product not found");

    // A store that archived its product is not selling it, so it does not hold the entry hostage.
    const linked = await db
      .select({ id: products.id, isArchived: products.isArchived })
      .from(products)
      .where(eq(products.masterProductId, masterProductId));
    const selling = linked.filter((row) => !row.isArchived);
    if (selling.length > 0) {
      throw conflict(
        "Store products still sell this catalogue entry",
        "MASTER_PRODUCT_IN_USE",
        { linkedProducts: selling.length, archivedLinkedProducts: linked.length - selling.length },
      );
    }

    await db.delete(masterProducts).where(eq(masterProducts.id, masterProductId));
    res.json({ deleted: true, masterProductId });
  },
);

/**
 * Two entries for the same thing: move every store onto the survivor, carry the size links across by
 * label so a replacement still matches the right pack, then remove the duplicate.
 */
adminCatalogRouter.post(
  "/master-products/:id/merge",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: mergeMasterBody }),
  async (req, res) => {
    const sourceId = Number(req.params.id);
    const { intoMasterProductId: targetId } = req.body as z.infer<typeof mergeMasterBody>;
    if (sourceId === targetId) {
      throw badRequest("An entry cannot be merged into itself", "MERGE_INTO_SELF");
    }

    const merged = await db.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(masterProducts)
        .where(eq(masterProducts.id, sourceId));
      if (!source) throw notFound("Master product not found", "MASTER_PRODUCT_NOT_FOUND");

      const [target] = await tx
        .select()
        .from(masterProducts)
        .where(eq(masterProducts.id, targetId));
      if (!target) {
        throw notFound("Target master product not found", "TARGET_MASTER_PRODUCT_NOT_FOUND");
      }
      if (target.status !== MASTER_PRODUCT_STATUSES.APPROVED) {
        throw conflict(
          "Links can only move onto an approved catalogue entry",
          "TARGET_MASTER_PRODUCT_NOT_APPROVED",
        );
      }

      const sourceVariants = await tx
        .select()
        .from(masterProductVariants)
        .where(eq(masterProductVariants.masterProductId, sourceId));
      const targetVariants = await tx
        .select()
        .from(masterProductVariants)
        .where(eq(masterProductVariants.masterProductId, targetId));

      const linkedProducts = await tx
        .select({ id: products.id })
        .from(products)
        .where(eq(products.masterProductId, sourceId));

      let remappedVariants = 0;
      for (const product of linkedProducts) {
        await tx
          .update(products)
          .set({ masterProductId: targetId, updatedAt: new Date() })
          .where(eq(products.id, product.id));

        const variants = await tx
          .select()
          .from(productVariants)
          .where(eq(productVariants.productId, product.id));
        for (const variant of variants) {
          if (variant.masterVariantId === null) {
            continue;
          }
          const sourceVariant = sourceVariants.find((row) => row.id === variant.masterVariantId);
          if (!sourceVariant) {
            continue;
          }
          const match =
            targetVariants.find(
              (row) => row.label === sourceVariant.label && row.unitType === sourceVariant.unitType,
            ) ?? targetVariants.find((row) => row.label === sourceVariant.label);
          await tx
            .update(productVariants)
            .set({ masterVariantId: match?.id ?? null })
            .where(eq(productVariants.id, variant.id));
          if (match) {
            remappedVariants += 1;
          }
        }
      }

      await tx.delete(masterProducts).where(eq(masterProducts.id, sourceId));

      let survivor = target;
      if (!target.barcode && source.barcode) {
        const [updatedTarget] = await tx
          .update(masterProducts)
          .set({ barcode: source.barcode, updatedAt: new Date() })
          .where(eq(masterProducts.id, targetId))
          .returning();
        survivor = updatedTarget;
      }

      return {
        masterProduct: survivor,
        movedProducts: linkedProducts.length,
        remappedVariants,
        removedMasterProductId: sourceId,
      };
    });

    res.json({ merged: true, ...merged });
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

adminCatalogRouter.get(
  "/products/featured",
  requireRoles(USER_ROLES.ADMIN),
  async (_req, res) => {
    const rows = await db
      .select({ product: products, store: stores })
      .from(products)
      .innerJoin(stores, eq(products.storeId, stores.id))
      .where(and(eq(products.isFeatured, true), eq(products.isArchived, false)))
      .orderBy(asc(products.featuredSortOrder), desc(products.updatedAt));

    const prodIds = rows.map((r) => r.product.id);
    const images =
      prodIds.length > 0
        ? await db
            .select()
            .from(productImages)
            .where(inArray(productImages.productId, prodIds))
            .orderBy(asc(productImages.sortOrder), asc(productImages.id))
        : [];
    const variants =
      prodIds.length > 0
        ? await db
            .select()
            .from(productVariants)
            .where(
              and(inArray(productVariants.productId, prodIds), eq(productVariants.isArchived, false)),
            )
            .orderBy(asc(productVariants.sortOrder), asc(productVariants.id))
        : [];

    const firstImageByProd = new Map<number, string>();
    for (const img of images) {
      if (!firstImageByProd.has(img.productId)) firstImageByProd.set(img.productId, img.imageUrl);
    }
    const firstVariantByProd = new Map<number, (typeof variants)[number]>();
    for (const v of variants) {
      if (!firstVariantByProd.has(v.productId)) firstVariantByProd.set(v.productId, v);
    }

    res.json({
      products: rows.map((r) => {
        const v = firstVariantByProd.get(r.product.id);
        return {
          productId: r.product.id,
          name: r.product.name,
          storeId: r.store.id,
          storeName: r.store.name,
          isAvailable: r.product.isAvailable,
          isFeatured: r.product.isFeatured,
          featuredSortOrder: r.product.featuredSortOrder,
          featuredLabel: r.product.featuredLabel,
          imageUrl: firstImageByProd.get(r.product.id) ?? null,
          variantLabel: v?.label ?? null,
          pricePiasters: v?.pricePiasters ?? null,
        };
      }),
    });
  },
);

adminCatalogRouter.patch(
  "/products/:id/featured",
  requireRoles(USER_ROLES.ADMIN),
  validate({ params: adminIdParam, body: productFeaturedBody }),
  async (req, res) => {
    const productId = Number(req.params.id);
    const body = req.body as z.infer<typeof productFeaturedBody>;

    const [updated] = await db
      .update(products)
      .set({
        isFeatured: body.isFeatured,
        ...(body.featuredSortOrder !== undefined
          ? { featuredSortOrder: body.featuredSortOrder }
          : {}),
        ...(body.featuredLabel !== undefined ? { featuredLabel: body.featuredLabel } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(products.id, productId), eq(products.isArchived, false)))
      .returning();
    if (!updated) throw notFound("Product not found");

    res.json({ product: updated });
  },
);
