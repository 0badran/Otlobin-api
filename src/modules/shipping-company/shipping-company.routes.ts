import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { GOODS_TAKEN_STOP_STATUSES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { orderStops, parentOrders, stores, users } from "../../db/schema/index.ts";
import { authAttemptLimiter } from "../../middlewares/rate-limit.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  emitAndPushToStore,
  emitAndPushToUser,
  notifyDriverAssigned,
} from "../../services/notification.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import {
  assignDriverBody,
  availableOrdersQuerySchema,
  commissionClaimListQuerySchema,
  companyDriversQuerySchema,
  companyIdParam,
  companyOrdersQuerySchema,
  companyPasswordBody,
  companyStatsQuerySchema,
  createCompanyDriverBody,
  submitCommissionClaimBody,
  updateCompanyAddressBody,
  updateCompanyDriverBody,
} from "./shipping-company.schema.ts";
import {
  assignDriverToOrder,
  confirmOrderCollection,
  createCompanyDriver,
  getCompanyDriverDetail,
  getCompanyProfile,
  getCompanyStats,
  hasCompanyAddress,
  listAvailableOrders,
  listCompanyDrivers,
  listCompanyOrders,
  reassignCompanyOrderDriver,
  updateCompanyAddress,
  updateCompanyDriver,
} from "./shipping-company.service.ts";
import {
  getCommissionSummary,
  listCompanyClaims,
  submitCommissionClaim,
} from "../../services/commission-claims.service.ts";

export const shippingCompanyRoutes = Router();

shippingCompanyRoutes.get("/me", async (req, res) => {
  const company = await getCompanyProfile(req.user!.id);
  const drivers = await listCompanyDrivers(company.id);
  res.json({
    company: {
      ...company,
      // hasDefaultPassword says the password is still the phone number, hasAddress says the address
      // is still incomplete. Together they drive the first-login nudge; neither blocks anything.
      hasAddress: hasCompanyAddress(company),
      driversCount: drivers.length,
      availableDriversCount: drivers.filter((d) => d.isAvailable && d.isActive).length,
    },
  });
});

/**
 * The company sets its own password. Mirrors PATCH /driver/password and PATCH /store/me/password:
 * verify the current one, hash the new one, and clear hasDefaultPassword. Active sessions are NOT
 * revoked automatically; signing out other devices requires POST /api/v1/auth/logout-all explicitly.
 */
shippingCompanyRoutes.patch(
  "/me/password",
  authAttemptLimiter,
  validate({ body: companyPasswordBody }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body as z.infer<typeof companyPasswordBody>;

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

shippingCompanyRoutes.patch(
  "/me/address",
  validate({ body: updateCompanyAddressBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof updateCompanyAddressBody>;
    const address = await updateCompanyAddress(req.user!.id, body);
    res.json({
      address: {
        governorate: address.governorate,
        city: address.city,
        addressText: address.addressText,
        lat: address.lat,
        lng: address.lng,
      },
      hasAddress: hasCompanyAddress(address),
    });
  },
);

shippingCompanyRoutes.get(
  "/drivers",
  validate({ query: companyDriversQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof companyDriversQuerySchema>;
    const drivers = await listCompanyDrivers(req.user!.id, {
      availableOnly: query.available === true,
    });
    res.json({ drivers });
  },
);

shippingCompanyRoutes.get(
  "/drivers/:id",
  validate({ params: companyIdParam }),
  async (req, res) => {
    const detail = await getCompanyDriverDetail(req.user!.id, Number(req.params.id));
    res.json(detail);
  },
);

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

shippingCompanyRoutes.patch(
  "/orders/:id/reassign-driver",
  validate({ params: companyIdParam, body: assignDriverBody }),
  async (req, res) => {
    const body = req.body as z.infer<typeof assignDriverBody>;
    const result = await reassignCompanyOrderDriver(
      req.user!.id,
      req.user!.id,
      Number(req.params.id),
      body.driverId,
    );
    res.json({
      order: {
        id: result.order.id,
        orderNumber: result.order.orderNumber,
        status: result.order.status,
        driverId: body.driverId,
        driverName: result.driverName,
        previousDriverId: result.previousDriverId,
      },
    });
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

  // Once any stop is picked up the driver is carrying stock, so the order can no longer be handed
  // to someone else. The dashboard reads canReassign to hide the button.
  const hasPickedUpStops = stops.some((stop) =>
    (GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(stop.status),
  );

  res.json({
    order: {
      ...row.order,
      deliveryFeePiasters: row.order.baseDeliveryFeePiasters + row.order.extraStopsFeePiasters,
      hasPickedUpStops,
      canReassign: !hasPickedUpStops,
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

    // The driver's only entry point: the full brief, stops and amounts included.
    await notifyDriverAssigned(result.order.id, body.driverId);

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

/**
 * The company records that it received the order's money. Record only: it does not settle anything
 * and no claim depends on it.
 */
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
      },
    });
  },
);

/**
 * What the company owes the platform right now: the total, the Cairo-week breakdown, the claim
 * waiting for review, and the last few claims.
 */
shippingCompanyRoutes.get("/commission", async (req, res) => {
  res.json({ commission: await getCommissionSummary(req.user!.id) });
});

/**
 * The company declares it handed the money over. The server takes the whole outstanding balance at
 * this moment, so a claim can never skip part of it, and refuses a second claim while one waits.
 */
shippingCompanyRoutes.post(
  "/commission/claims",
  // The only thing the client may send is its own reference, so a body is optional.
  validate({ body: submitCommissionClaimBody.default({}) }),
  async (req, res) => {
    const body = req.body as z.infer<typeof submitCommissionClaimBody>;
    const claim = await submitCommissionClaim(req.user!.id, req.user!.id, body.referenceNote ?? null);
    res.status(201).json({ claim });
  },
);

shippingCompanyRoutes.get(
  "/commission/claims",
  validate({ query: commissionClaimListQuerySchema }),
  async (req, res) => {
    const query = req.validatedQuery as z.infer<typeof commissionClaimListQuerySchema>;
    const claims = await listCompanyClaims(req.user!.id, { status: query.status, limit: query.limit });
    res.json({ claims });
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
