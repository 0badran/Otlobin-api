import bcrypt from "bcryptjs";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { PARENT_ORDER_STATUSES, STOP_STATUSES, USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  driverProfiles,
  orderStops,
  parentOrders,
  stores,
  users,
} from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { authAttemptLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { imageUpload } from "../../middlewares/upload.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getPlatformSettingsRow } from "../../services/cart-pricing.service.ts";
import { saveCompressedImage } from "../../services/image.service.ts";
import { isStopDropped } from "../../services/order-lifecycle.service.ts";
import { buildEtaRangeMinutes, getRoadRoute } from "../../services/routing.service.ts";
import { getSocketIO } from "../../realtime/socket.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import { ageFromBirthDate } from "../../utils/validation.ts";
import {
  driverLocationBody,
  driverPasswordBody,
  driverProfileBody,
  driverStopIdParam,
  failDeliveryBody,
  parentOrderIdParam,
} from "./driver.schema.ts";
import {
  arriveAtStop,
  completeOrderDelivery,
  failOrderDelivery,
} from "./driver.service.ts";

export const driverRouter = Router();

async function fetchStopsWithStoreInfo(orderIds: number[], acceptedOnly = false) {
  if (orderIds.length === 0) {
    return [];
  }
  const condition = acceptedOnly
    ? and(inArray(orderStops.parentOrderId, orderIds), eq(orderStops.status, STOP_STATUSES.ACCEPTED))
    : inArray(orderStops.parentOrderId, orderIds);

  return db
    .select({ stop: orderStops, storeName: stores.name, storeAddress: stores.addressText })
    .from(orderStops)
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .where(condition);
}

driverRouter.use(requireAuth, requireRoles(USER_ROLES.DRIVER));

driverRouter.post("/location", validate({ body: driverLocationBody }), async (req, res) => {
  const { lat, lng } = req.body as z.infer<typeof driverLocationBody>;
  const now = new Date();
  const [profile] = await db
    .update(driverProfiles)
    .set({ currentLat: lat, currentLng: lng, lastLocationAt: now })
    .where(eq(driverProfiles.userId, req.user!.id))
    .returning();

  const activeOrders = await db
    .select({
      id: parentOrders.id,
      addressSnapshot: parentOrders.addressSnapshot,
    })
    .from(parentOrders)
    .where(
      and(
        eq(parentOrders.driverId, req.user!.id),
        inArray(parentOrders.status, [
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
          PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
        ]),
      ),
    );

  const io = getSocketIO();
  if (io && activeOrders.length > 0) {
    const settings = await getPlatformSettingsRow();
    const updatedAt = now.toISOString();
    await Promise.all(
      activeOrders.map(async (o) => {
        // Live route calculation without cache so the customer sees real-time distance and ETA.
        const route = await getRoadRoute(
          { lat, lng },
          { lat: o.addressSnapshot.lat, lng: o.addressSnapshot.lng },
        );
        io.to(`order:${o.id}`).emit("driver:location_updated", {
          parentOrderId: o.id,
          lat,
          lng,
          distanceMode: "driver_to_customer",
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          etaRangeMinutes: buildEtaRangeMinutes(
            route.durationSeconds,
            settings.deliveryTimeBufferMinutes,
          ),
          updatedAt,
        });
      }),
    );
  }
  res.json({ driverProfile: profile });
});

driverRouter.get("/profile", async (req, res) => {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      phone: users.phone,
      hasDefaultPassword: users.hasDefaultPassword,
      vehicleType: driverProfiles.vehicleType,
      isAvailable: driverProfiles.isAvailable,
      photoUrl: driverProfiles.photoUrl,
      birthDate: driverProfiles.birthDate,
      currentLat: driverProfiles.currentLat,
      currentLng: driverProfiles.currentLng,
      lastLocationAt: driverProfiles.lastLocationAt,
    })
    .from(users)
    .leftJoin(driverProfiles, eq(driverProfiles.userId, users.id))
    .where(eq(users.id, req.user!.id));

  if (!row) {
    throw notFound("Driver profile not found");
  }

  res.json({
    profile: { ...row, age: row.birthDate ? ageFromBirthDate(row.birthDate) : null },
  });
});

driverRouter.patch("/profile", validate({ body: driverProfileBody }), async (req, res) => {
  const body = req.body as z.infer<typeof driverProfileBody>;

  if (body.birthDate !== undefined) {
    await db
      .update(driverProfiles)
      .set({ birthDate: body.birthDate })
      .where(eq(driverProfiles.userId, req.user!.id));
  }

  const [profile] = await db
    .select()
    .from(driverProfiles)
    .where(eq(driverProfiles.userId, req.user!.id));

  res.json({
    profile: {
      userId: req.user!.id,
      photoUrl: profile?.photoUrl ?? null,
      birthDate: profile?.birthDate ?? null,
      age: profile?.birthDate ? ageFromBirthDate(profile.birthDate) : null,
      vehicleType: profile?.vehicleType ?? null,
      isAvailable: profile?.isAvailable ?? false,
    },
  });
});

driverRouter.post("/profile/photo", imageUpload.single("photo"), async (req, res) => {
  if (!req.file) {
    throw badRequest("No photo uploaded", "MISSING_FILE");
  }
  const photoUrl = await saveCompressedImage(req.file.buffer, "drivers");
  await db
    .update(driverProfiles)
    .set({ photoUrl })
    .where(eq(driverProfiles.userId, req.user!.id));
  res.json({ photoUrl });
});

driverRouter.patch(
  "/password",
  authAttemptLimiter,
  validate({ body: driverPasswordBody }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body as z.infer<typeof driverPasswordBody>;

    const [user] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user?.passwordHash) {
      throw badRequest("This account has no password to change", "NO_PASSWORD");
    }

    const matches = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!matches) {
      throw badRequest("Current password is incorrect", "INVALID_PASSWORD");
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await db
      .update(users)
      .set({ passwordHash, hasDefaultPassword: false, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    res.json({
      message: "Password changed successfully.",
      requiresRelogin: false,
      hasDefaultPassword: false,
    });
  },
);

/**
 * Everything the driver has to work, and only that: the company assigns, so there is no pool.
 *
 * The customer's address and phone stay hidden until the last store's pickup OTP has been verified,
 * which is exactly when the order becomes out_for_delivery. Until then the driver gets the stops he
 * has to visit and a pickup counter; he has no reason to call the customer before he is carrying
 * the goods.
 */
driverRouter.get("/orders/active", async (req, res) => {
  const orders = await db
    .select()
    .from(parentOrders)
    .where(
      and(
        eq(parentOrders.driverId, req.user!.id),
        inArray(parentOrders.status, [
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
          PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
          PARENT_ORDER_STATUSES.RETURNING,
        ]),
      ),
    )
    .orderBy(desc(parentOrders.updatedAt));

  const orderIds = orders.map((o) => o.id);
  const stops = await fetchStopsWithStoreInfo(orderIds);

  const customerIds = [...new Set(orders.map((o) => o.customerId))];
  const customers =
    customerIds.length === 0
      ? []
      : await db
          .select({ id: users.id, name: users.name, phone: users.phone })
          .from(users)
          .where(inArray(users.id, customerIds));
  const customerById = new Map(customers.map((c) => [c.id, c]));

  res.json({
    orders: orders.map((order) => {
      const orderStops = stops
        .filter((s) => s.stop.parentOrderId === order.id)
        .map((s) => ({ ...s.stop, storeName: s.storeName, storeAddress: s.storeAddress }));
      const activeStops = orderStops.filter((s) => !isStopDropped(s.status));
      const pickedUpStops = activeStops.filter((s) => s.status === STOP_STATUSES.PICKED_UP).length;
      const customerUnlocked = order.status === PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY;
      const customer = customerById.get(order.customerId);
      const { addressSnapshot, ...rest } = order;

      return {
        ...rest,
        pickupProgress: { pickedUpStops, totalStops: activeStops.length },
        addressSnapshot: customerUnlocked ? addressSnapshot : null,
        customer:
          customerUnlocked && customer
            ? {
                name: customer.name,
                phone: addressSnapshot?.phone ?? customer.phone,
                secondaryPhone: addressSnapshot?.secondaryPhone ?? null,
              }
            : null,
        stops: orderStops,
      };
    }),
  });
});

driverRouter.post(
  "/stops/:stopId/arrive",
  validate({ params: driverStopIdParam, body: driverLocationBody }),
  async (req, res) => {
    const { lat, lng } = req.body as z.infer<typeof driverLocationBody>;
    const result = await arriveAtStop(req.user!.id, Number(req.params.stopId), lat, lng);
    res.json(result);
  },
);

driverRouter.post(
  "/orders/:parentOrderId/deliver",
  validate({ params: parentOrderIdParam }),
  async (req, res) => {
    const order = await completeOrderDelivery(req.user!.id, Number(req.params.parentOrderId));
    res.json({ order });
  },
);

driverRouter.post(
  "/orders/:parentOrderId/fail-delivery",
  validate({ params: parentOrderIdParam, body: failDeliveryBody }),
  async (req, res) => {
    const result = await failOrderDelivery(
      req.user!.id,
      Number(req.params.parentOrderId),
      req.body as z.infer<typeof failDeliveryBody>,
    );
    res.json(result);
  },
);
