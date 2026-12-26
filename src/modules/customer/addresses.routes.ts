import { and, asc, desc, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { db, type DbTransaction } from "../../db/index.ts";
import { addresses, deliveryAreas, deliveryZones } from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { assertPointInServiceArea } from "../../services/service-area.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import { addressBody, addressPatchBody, customerIdParam } from "./customer.schema.ts";

export const addressesRouter = Router();

async function ensureActiveDeliveryArea(areaId: number) {
  const [area] = await db
    .select()
    .from(deliveryAreas)
    .where(and(eq(deliveryAreas.id, areaId), eq(deliveryAreas.isActive, true)));
  if (!area) throw badRequest("منطقة التوصيل غير متاحة حالياً", "INVALID_AREA");
  return area;
}

async function clearDefaultAddresses(tx: DbTransaction, userId: number): Promise<void> {
  await tx.update(addresses).set({ isDefault: false }).where(eq(addresses.userId, userId));
}

// Delivery areas (delivery fees hidden unless showDeliveryFeeBeforeCart is enabled)
addressesRouter.get("/delivery-areas", async (_req, res) => {
  const settings = await getPlatformSettingsRow();
  const rows = await db
    .select({ area: deliveryAreas, zone: deliveryZones })
    .from(deliveryAreas)
    .innerJoin(deliveryZones, eq(deliveryAreas.deliveryZoneId, deliveryZones.id))
    .where(and(eq(deliveryAreas.isActive, true), eq(deliveryZones.isActive, true)))
    .orderBy(asc(deliveryAreas.id));

  res.json({
    showDeliveryFeeBeforeCart: settings.showDeliveryFeeBeforeCart,
    areas: rows.map((r) => {
      const extraStoreFeePiasters =
        r.zone.extraStoreFeePiastersOverride ?? settings.extraStoreFeePiasters;
      return {
        id: r.area.id,
        name: r.area.name,
        zoneId: r.zone.id,
        zoneName: r.zone.name,
        ...(settings.showDeliveryFeeBeforeCart
          ? {
              baseDeliveryFeePiasters: r.zone.baseDeliveryFeePiasters,
              extraStoreFeePiasters,
              description: `التوصيل يبدأ من ${r.zone.baseDeliveryFeePiasters / 100} ج.م +${extraStoreFeePiasters / 100} ج.م لكل محل إضافي`,
            }
          : {}),
      };
    }),
  });
});

addressesRouter.get(
  "/addresses",
  requireAuth,
  requireRoles(USER_ROLES.CUSTOMER),
  async (req, res) => {
    const rows = await db
      .select({ address: addresses, areaName: deliveryAreas.name })
      .from(addresses)
      .innerJoin(deliveryAreas, eq(addresses.areaId, deliveryAreas.id))
      .where(eq(addresses.userId, req.user!.id))
      .orderBy(desc(addresses.isDefault), desc(addresses.id));

    res.json({
      addresses: rows.map((r) => ({ ...r.address, areaName: r.areaName })),
    });
  },
);

addressesRouter.post(
  "/addresses",
  requireAuth,
  requireRoles(USER_ROLES.CUSTOMER),
  validate({ body: addressBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof addressBody>;
    await ensureActiveDeliveryArea(body.areaId);
    assertPointInServiceArea(body.lat, body.lng);

    const created = await db.transaction(async (tx) => {
      if (body.isDefault) {
        await clearDefaultAddresses(tx, req.user!.id);
      }
      const [addr] = await tx
        .insert(addresses)
        .values({
          userId: req.user!.id,
          areaId: body.areaId,
          label: body.label,
          street: body.street,
          building: body.building ?? null,
          floor: body.floor ?? null,
          apartment: body.apartment ?? null,
          landmark: body.landmark ?? null,
          phone: body.phone,
          secondaryPhone: body.secondaryPhone ?? null,
          lat: body.lat,
          lng: body.lng,
          isDefault: body.isDefault ?? false,
        })
        .returning();
      return addr;
    });

    res.status(201).json({ address: created });
  },
);

addressesRouter.patch(
  "/addresses/:id",
  requireAuth,
  requireRoles(USER_ROLES.CUSTOMER),
  validate({ params: customerIdParam, body: addressPatchBody }),
  async (req, res) => {
    const addressId = Number(req.params.id);
    const body = req.body as z.infer<typeof addressPatchBody>;

    const [existing] = await db
      .select()
      .from(addresses)
      .where(and(eq(addresses.id, addressId), eq(addresses.userId, req.user!.id)));
    if (!existing) throw notFound("العنوان غير موجود");

    if (body.areaId) {
      await ensureActiveDeliveryArea(body.areaId);
    }

    if (body.lat !== undefined || body.lng !== undefined) {
      assertPointInServiceArea(body.lat ?? existing.lat, body.lng ?? existing.lng);
    }

    const updated = await db.transaction(async (tx) => {
      if (body.isDefault) {
        await clearDefaultAddresses(tx, req.user!.id);
      }
      const [addr] = await tx
        .update(addresses)
        .set(body)
        .where(and(eq(addresses.id, addressId), eq(addresses.userId, req.user!.id)))
        .returning();
      return addr;
    });

    res.json({ address: updated });
  },
);

addressesRouter.delete(
  "/addresses/:id",
  requireAuth,
  requireRoles(USER_ROLES.CUSTOMER),
  validate({ params: customerIdParam }),
  async (req, res) => {
    const addressId = Number(req.params.id);
    const deleted = await db
      .delete(addresses)
      .where(and(eq(addresses.id, addressId), eq(addresses.userId, req.user!.id)))
      .returning();
    if (deleted.length === 0) throw notFound("العنوان غير موجود");
    res.json({ message: "تم حذف العنوان بنجاح" });
  },
);
