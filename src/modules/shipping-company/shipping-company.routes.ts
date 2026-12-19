import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/index.ts";
import { orderStops, parentOrders, stores, users } from "../../db/schema/index.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { emitAndPushToStore, emitAndPushToUser } from "../../services/notification.service.ts";
import { notFound } from "../../utils/errors.ts";
import {
  assignDriverBody,
  availableOrdersQuerySchema,
  companyIdParam,
  companyOrdersQuerySchema,
  companyStatsQuerySchema,
  createCompanyDriverBody,
  updateCompanyDriverBody,
} from "./shipping-company.schema.ts";
import {
  assignDriverToOrder,
  confirmOrderCollection,
  createCompanyDriver,
  getCompanyProfile,
  getCompanyStats,
  listAvailableOrders,
  listCompanyDrivers,
  listCompanyOrders,
  updateCompanyDriver,
} from "./shipping-company.service.ts";

export const shippingCompanyRoutes = Router();

shippingCompanyRoutes.get("/me", async (req, res) => {
  const company = await getCompanyProfile(req.user!.id);
  const drivers = await listCompanyDrivers(company.id);
  res.json({
    company: {
      ...company,
      driversCount: drivers.length,
      availableDriversCount: drivers.filter((d) => d.isAvailable && d.isActive).length,
    },
  });
});

shippingCompanyRoutes.get("/drivers", async (req, res) => {
  const drivers = await listCompanyDrivers(req.user!.id);
  res.json({ drivers });
});

shippingCompanyRoutes.post(
  "/drivers",
  validate({ body: createCompanyDriverBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof createCompanyDriverBody>;
    // The phone number is the initial password. The driver changes it from their own profile.
    const passwordHash = await bcrypt.hash(body.phone, 10);
    const driver = await createCompanyDriver(req.user!.id, {
      name: body.name,
      phone: body.phone,
      passwordHash,
      vehicleType: body.vehicleType,
    });
    res.status(201).json({ driver });
  },
);

shippingCompanyRoutes.patch(
  "/drivers/:id",
  validate({ params: companyIdParam, body: updateCompanyDriverBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof updateCompanyDriverBody>;
    const driver = await updateCompanyDriver(req.user!.id, Number(req.params.id), body);
    res.json({ driver });
  },
);

shippingCompanyRoutes.get(
  "/orders/available",
  validate({ query: availableOrdersQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof availableOrdersQuerySchema>;
    const orders = await listAvailableOrders(query.limit, query.offset);
    res.json({ orders });
  },
);

shippingCompanyRoutes.get(
  "/orders",
  validate({ query: companyOrdersQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof companyOrdersQuerySchema>;
    const orders = await listCompanyOrders(req.user!.id, query);
    res.json({ orders });
  },
);

shippingCompanyRoutes.get("/orders/:id", validate({ params: companyIdParam }), async (req, res) => {
  const companyId = req.user!.id;
  const [row] = await db
    .select({ order: parentOrders, driverCompanyId: users.shippingCompanyId })
    .from(parentOrders)
    .leftJoin(users, eq(parentOrders.driverId, users.id))
    .where(eq(parentOrders.id, Number(req.params.id)));

  if (!row || row.driverCompanyId !== companyId) {
    throw notFound("Order not found");
  }

  const stops = await db
    .select({
      stopId: orderStops.id,
      stopCode: orderStops.stopCode,
      status: orderStops.status,
      storeId: stores.id,
      storeName: stores.name,
      storeAddress: stores.addressText,
      storePhone: stores.phone,
      storeLat: stores.lat,
      storeLng: stores.lng,
      driverPayStorePiasters: orderStops.driverPayStorePiasters,
      returnedAt: orderStops.returnedAt,
    })
    .from(orderStops)
    .innerJoin(stores, eq(orderStops.storeId, stores.id))
    .where(eq(orderStops.parentOrderId, row.order.id));

  res.json({
    order: {
      ...row.order,
      deliveryFeePiasters: row.order.baseDeliveryFeePiasters + row.order.extraStopsFeePiasters,
      stops,
    },
  });
});

shippingCompanyRoutes.post(
  "/orders/:id/assign-driver",
  validate({ params: companyIdParam, body: assignDriverBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof assignDriverBody>;
    const result = await assignDriverToOrder(
      req.user!.id,
      req.user!.id,
      Number(req.params.id),
      body.driverId,
    );

    for (const stop of result.stops) {
      await emitAndPushToStore(stop.storeId, "store:driver_assigned", {
        parentOrderId: result.order.id,
        stopId: stop.id,
        driverId: body.driverId,
      });
    }

    await emitAndPushToUser(
      body.driverId,
      "driver:assigned_order",
      { parentOrderId: result.order.id, orderNumber: result.orderNumber },
      {
        title: "Otlob In - طلب جديد",
        body: `تم تعيينك على الطلب ${result.orderNumber}`,
        highPrioritySound: true,
      },
    );

    await emitAndPushToUser(result.customerId, "order:driver_assigned", {
      parentOrderId: result.order.id,
      driverId: body.driverId,
    });

    res.json({
      order: {
        id: result.order.id,
        orderNumber: result.order.orderNumber,
        status: result.order.status,
        driverId: body.driverId,
        driverName: result.driverName,
      },
    });
  },
);

shippingCompanyRoutes.post(
  "/orders/:id/confirm-collection",
  validate({ params: companyIdParam }),
  async (req, res) => {
    const order = await confirmOrderCollection(req.user!.id, req.user!.id, Number(req.params.id));
    res.json({
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        collectionConfirmedAt: order.collectionConfirmedAt,
        collectionApprovedAt: order.collectionApprovedAt,
      },
    });
  },
);

shippingCompanyRoutes.get(
  "/stats",
  validate({ query: companyStatsQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof companyStatsQuerySchema>;
    const to = query.to ?? new Date();
    const from = query.from ?? new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000);
    const stats = await getCompanyStats(req.user!.id, from, to);
    res.json({ stats });
  },
);
