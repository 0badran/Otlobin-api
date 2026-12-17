import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { PARENT_ORDER_STATUSES, STOP_STATUSES, USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  deliveryAreas,
  driverProfiles,
  orderStops,
  parentOrders,
  stores,
} from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { getOrderDeliveryFeeTotal } from "../../services/pricing.service.ts";
import { getSocketIO } from "../../realtime/socket.ts";
import { notFound } from "../../utils/errors.ts";
import {
  driverAvailabilityBody,
  driverLocationBody,
  driverStopIdParam,
  failDeliveryBody,
  parentOrderIdParam,
} from "./driver.schema.ts";
import {
  acceptReadyOrder,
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

driverRouter.patch("/availability", validate({ body: driverAvailabilityBody }), async (req, res) => {
  const { isAvailable } = req.body as z.infer<typeof driverAvailabilityBody>;
  const [profile] = await db
    .update(driverProfiles)
    .set({ isAvailable })
    .where(eq(driverProfiles.userId, req.user!.id))
    .returning();
  if (!profile) throw notFound("Driver profile not found");
  res.json({ driverProfile: profile });
});

driverRouter.post("/location", validate({ body: driverLocationBody }), async (req, res) => {
  const { lat, lng } = req.body as z.infer<typeof driverLocationBody>;
  const now = new Date();
  const [profile] = await db
    .update(driverProfiles)
    .set({ currentLat: lat, currentLng: lng, lastLocationAt: now })
    .where(eq(driverProfiles.userId, req.user!.id))
    .returning();

  const activeOrders = await db
    .select({ id: parentOrders.id })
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
  if (io) {
    for (const o of activeOrders) {
      io.to(`order:${o.id}`).emit("driver:location_updated", {
        parentOrderId: o.id,
        lat,
        lng,
        updatedAt: now.toISOString(),
      });
    }
  }
  res.json({ driverProfile: profile });
});

driverRouter.get("/orders/available", async (_req, res) => {
  const orders = await db
    .select({ order: parentOrders, areaNameAr: deliveryAreas.nameAr })
    .from(parentOrders)
    .innerJoin(deliveryAreas, eq(parentOrders.deliveryAreaId, deliveryAreas.id))
    .where(and(eq(parentOrders.status, PARENT_ORDER_STATUSES.READY_FOR_DRIVER), isNull(parentOrders.driverId)))
    .orderBy(desc(parentOrders.createdAt));

  const orderIds = orders.map((o) => o.order.id);
  const stops = await fetchStopsWithStoreInfo(orderIds, true);

  res.json({
    orders: orders.map((o) => ({
      id: o.order.id,
      orderNumber: o.order.orderNumber,
      areaNameAr: o.areaNameAr,
      stopsCount: o.order.stopsCount,
      totalDriverPayStoresPiasters: o.order.totalDriverPayStoresPiasters,
      deliveryFeePiasters: getOrderDeliveryFeeTotal(o.order),
      appliedDebtPiasters: o.order.appliedDebtPiasters,
      totalCustomerDuePiasters: o.order.totalCustomerDuePiasters,
      stops: stops
        .filter((s) => s.stop.parentOrderId === o.order.id)
        .map((s) => ({
          stopId: s.stop.id,
          stopCode: s.stop.stopCode,
          storeName: s.storeName,
          storeAddress: s.storeAddress,
          driverPayStorePiasters: s.stop.driverPayStorePiasters,
        })),
    })),
  });
});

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

  res.json({
    orders: orders.map((o) => ({
      ...o,
      stops: stops
        .filter((s) => s.stop.parentOrderId === o.id)
        .map((s) => ({ ...s.stop, storeName: s.storeName, storeAddress: s.storeAddress })),
    })),
  });
});

driverRouter.post(
  "/orders/:parentOrderId/accept",
  validate({ params: parentOrderIdParam }),
  async (req, res) => {
    const order = await acceptReadyOrder(req.user!.id, Number(req.params.parentOrderId));
    res.json({ order });
  },
);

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
