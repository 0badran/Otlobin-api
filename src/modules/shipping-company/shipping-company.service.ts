import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  COMMISSION_CLAIM_ENTRY_TYPES,
  COMMISSION_CLAIM_STATUSES,
  GOODS_TAKEN_STOP_STATUSES,
  LEDGER_ENTRY_TYPES,
  PARENT_ORDER_STATUSES,
  STOP_STATUSES,
  USER_ROLES,
} from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  driverProfiles,
  financialLedger,
  orderStatusHistory,
  orderStops,
  parentOrders,
  shippingCompanyCommissionClaims,
  shippingCompanyProfiles,
  users,
} from "../../db/schema/index.ts";
import { revokePendingStopPickupOtps } from "../../services/order-lifecycle.service.ts";
import { notifyDriverAssigned } from "../../services/notification.service.ts";
import { badRequest, conflict, notFound } from "../../utils/errors.ts";
import { ageFromBirthDate } from "../../utils/validation.ts";
import { orderAreaLabel } from "../../utils/order-area.ts";

export async function getCompanyProfile(companyId: number) {
  const [company] = await db
    .select({
      id: users.id,
      name: users.name,
      companyName: users.companyName,
      phone: users.phone,
      isActive: users.isActive,
      hasDefaultPassword: users.hasDefaultPassword,
      governorate: shippingCompanyProfiles.governorate,
      city: shippingCompanyProfiles.city,
      addressText: shippingCompanyProfiles.addressText,
      lat: shippingCompanyProfiles.lat,
      lng: shippingCompanyProfiles.lng,
      createdAt: users.createdAt,
    })
    .from(users)
    .leftJoin(shippingCompanyProfiles, eq(shippingCompanyProfiles.userId, users.id))
    .where(and(eq(users.id, companyId), eq(users.role, USER_ROLES.SHIPPING_COMPANY)));
  if (!company) {
    throw notFound("Shipping company not found");
  }
  return company;
}

/**
 * Whether the company has an address yet. Derived from the row rather than stored as a column:
 * unlike a password (where only a hash exists, so the fact has to be recorded when it happens),
 * the address fields are the fact itself, so this can never drift and clearing the address flips
 * it back automatically. Governorate, city and the free-text address all have to be there; the
 * pin is optional because a company can type its address without granting location access.
 */
export function hasCompanyAddress(
  row: { governorate: string | null; city: string | null; addressText: string | null } | null | undefined,
): boolean {
  return Boolean(row?.governorate && row?.city && row?.addressText);
}

export async function companyHasAddress(companyId: number): Promise<boolean> {
  const [row] = await db
    .select({
      governorate: shippingCompanyProfiles.governorate,
      city: shippingCompanyProfiles.city,
      addressText: shippingCompanyProfiles.addressText,
    })
    .from(shippingCompanyProfiles)
    .where(eq(shippingCompanyProfiles.userId, companyId));
  return hasCompanyAddress(row);
}

export interface CompanyAddressInput {
  governorate?: string | null;
  city?: string | null;
  addressText?: string | null;
  lat?: number | null;
  lng?: number | null;
}

/**
 * Partial update of the company address: only the fields present in the body change, and an
 * explicit null clears one. lat/lng are resolved against what is stored so a single coordinate
 * can never end up set on its own.
 */
export async function updateCompanyAddress(companyId: number, input: CompanyAddressInput) {
  await getCompanyProfile(companyId);

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(shippingCompanyProfiles)
      .where(eq(shippingCompanyProfiles.userId, companyId));

    const lat = input.lat !== undefined ? input.lat : (existing?.lat ?? null);
    const lng = input.lng !== undefined ? input.lng : (existing?.lng ?? null);
    if ((lat === null) !== (lng === null)) {
      throw badRequest("lat and lng must be sent together", "COORDS_PAIRED");
    }

    const values = {
      governorate: input.governorate !== undefined ? input.governorate : (existing?.governorate ?? null),
      city: input.city !== undefined ? input.city : (existing?.city ?? null),
      addressText: input.addressText !== undefined ? input.addressText : (existing?.addressText ?? null),
      lat,
      lng,
      updatedAt: new Date(),
    };

    if (existing) {
      const [updated] = await tx
        .update(shippingCompanyProfiles)
        .set(values)
        .where(eq(shippingCompanyProfiles.userId, companyId))
        .returning();
      return updated;
    }

    const [created] = await tx
      .insert(shippingCompanyProfiles)
      .values({ userId: companyId, ...values })
      .returning();
    return created;
  });
}

export async function listCompanyDriverIds(companyId: number): Promise<number[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.shippingCompanyId, companyId), eq(users.role, USER_ROLES.DRIVER)));
  return rows.map((r) => r.id);
}

export async function listCompanyDrivers(
  companyId: number,
  filters: { availableOnly?: boolean } = {},
) {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      phone: users.phone,
      isActive: users.isActive,
      isBanned: users.isBanned,
      vehicleType: driverProfiles.vehicleType,
      isAvailable: driverProfiles.isAvailable,
      currentLat: driverProfiles.currentLat,
      currentLng: driverProfiles.currentLng,
      lastLocationAt: driverProfiles.lastLocationAt,
    })
    .from(users)
    .leftJoin(driverProfiles, eq(driverProfiles.userId, users.id))
    .where(and(eq(users.shippingCompanyId, companyId), eq(users.role, USER_ROLES.DRIVER)))
    .orderBy(asc(users.name));

  if (rows.length === 0) {
    return [];
  }

  const activeCounts = await db
    .select({ driverId: parentOrders.driverId, count: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(
        inArray(
          parentOrders.driverId,
          rows.map((r) => r.id),
        ),
        inArray(parentOrders.status, [
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
          PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
          PARENT_ORDER_STATUSES.RETURNING,
        ]),
      ),
    )
    .groupBy(parentOrders.driverId);

  const countMap = new Map(activeCounts.map((c) => [c.driverId, c.count]));
  const withCounts = rows.map((r) => ({
    ...r,
    activeOrdersCount: countMap.get(r.id) ?? 0,
    // What the assignment picker may offer: an inactive or unavailable driver cannot be assigned.
    isAssignable: r.isActive && r.isAvailable === true && !r.isBanned,
  }));
  return filters.availableOnly ? withCounts.filter((driver) => driver.isAssignable) : withCounts;
}

export async function getCompanyDriverOrThrow(companyId: number, driverId: number) {
  const [driver] = await db
    .select()
    .from(users)
    .where(
      and(
        eq(users.id, driverId),
        eq(users.role, USER_ROLES.DRIVER),
        eq(users.shippingCompanyId, companyId),
      ),
    );
  if (!driver) {
    throw notFound("Driver not found for this company");
  }
  return driver;
}

/**
 * One driver's page. Same isolation rule as the orders: a driver of another company is a 404, not
 * a hint that he exists.
 *
 * The two headline numbers use the same definitions as the company stats endpoint, just without a
 * date window:
 * - delivered: orders whose status is `delivered` and whose driver_id is this driver. An order that
 *   was delivered and later came back is `returned` by then, so it is counted once, as a return.
 * - returned: orders that still have at least one stop in `returning` or `returned`, which is the
 *   per-stop reality of a partial return. `returnedStops` counts the stops themselves.
 * The age comes from the birthdate, never stored.
 */
export async function getCompanyDriverDetail(companyId: number, driverId: number) {
  const driver = await getCompanyDriverOrThrow(companyId, driverId);

  const [profile] = await db
    .select()
    .from(driverProfiles)
    .where(eq(driverProfiles.userId, driverId));

  const [delivered] = await db
    .select({ orders: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(
        eq(parentOrders.driverId, driverId),
        eq(parentOrders.status, PARENT_ORDER_STATUSES.DELIVERED),
      ),
    );

  const [cancelled] = await db
    .select({ orders: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(eq(parentOrders.driverId, driverId), eq(parentOrders.status, PARENT_ORDER_STATUSES.CANCELLED)),
    );

  const [active] = await db
    .select({ orders: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(
        eq(parentOrders.driverId, driverId),
        inArray(parentOrders.status, [
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
          PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
          PARENT_ORDER_STATUSES.RETURNING,
        ]),
      ),
    );

  const [returns] = await db
    .select({
      orders: sql<number>`count(distinct ${orderStops.parentOrderId})::int`,
      stops: sql<number>`count(*)::int`,
    })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .where(
      and(
        eq(parentOrders.driverId, driverId),
        inArray(orderStops.status, [STOP_STATUSES.RETURNING, STOP_STATUSES.RETURNED]),
      ),
    );

  return {
    driver: {
      id: driver.id,
      name: driver.name,
      phone: driver.phone,
      isActive: driver.isActive,
      isBanned: driver.isBanned,
      createdAt: driver.createdAt,
      photoUrl: profile?.photoUrl ?? null,
      birthDate: profile?.birthDate ?? null,
      age: profile?.birthDate ? ageFromBirthDate(profile.birthDate) : null,
      vehicleType: profile?.vehicleType ?? null,
      isAvailable: profile?.isAvailable ?? false,
      lastLocation:
        profile?.currentLat != null && profile.currentLng != null
          ? { lat: profile.currentLat, lng: profile.currentLng, at: profile.lastLocationAt }
          : null,
    },
    stats: {
      deliveredOrders: delivered?.orders ?? 0,
      returnedOrders: returns?.orders ?? 0,
      returnedStops: returns?.stops ?? 0,
      cancelledOrders: cancelled?.orders ?? 0,
      activeOrders: active?.orders ?? 0,
    },
  };
}

export async function createCompanyDriver(
  companyId: number,
  input: { name: string; phone: string; passwordHash: string; vehicleType: string },
) {
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.phone, input.phone));
  if (existing) {
    throw conflict("Phone number is already registered", "PHONE_TAKEN");
  }

  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        phone: input.phone,
        name: input.name,
        passwordHash: input.passwordHash,
        role: USER_ROLES.DRIVER,
        shippingCompanyId: companyId,
        hasDefaultPassword: true,
      })
      .returning();

    const [profile] = await tx
      .insert(driverProfiles)
      .values({ userId: user.id, vehicleType: input.vehicleType, isAvailable: false })
      .returning();

    return { id: user.id, name: user.name, phone: user.phone, profile };
  });
}

export async function updateCompanyDriver(
  companyId: number,
  driverId: number,
  input: { isActive?: boolean; isAvailable?: boolean; vehicleType?: string },
) {
  await getCompanyDriverOrThrow(companyId, driverId);

  return db.transaction(async (tx) => {
    if (input.isActive !== undefined) {
      await tx
        .update(users)
        .set({
          isActive: input.isActive,
          tokenVersion: sql`${users.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, driverId));
    }
    if (input.vehicleType !== undefined || input.isAvailable !== undefined) {
      await tx
        .update(driverProfiles)
        .set({
          ...(input.vehicleType !== undefined ? { vehicleType: input.vehicleType } : {}),
          ...(input.isAvailable !== undefined ? { isAvailable: input.isAvailable } : {}),
        })
        .where(eq(driverProfiles.userId, driverId));
    }
    const [updated] = await tx.select().from(users).where(eq(users.id, driverId));
    const [profile] = await tx
      .select({ isAvailable: driverProfiles.isAvailable, vehicleType: driverProfiles.vehicleType })
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, driverId));
    return {
      id: updated.id,
      name: updated.name,
      phone: updated.phone,
      isActive: updated.isActive,
      isAvailable: profile?.isAvailable ?? false,
      vehicleType: profile?.vehicleType ?? null,
    };
  });
}

/**
 * The board a company picks work from. Deliberately thin: the area the order goes to, what it pays
 * the stores and how many stops it has. Store names, addresses and phones are not in this response
 * at all, they appear only on GET /orders/:id once the order belongs to the company, and so does
 * the full amount collected from the customer.
 */
export async function listAvailableOrders(limit: number, offset: number) {
  const rows = await db
    .select({
      id: parentOrders.id,
      orderNumber: parentOrders.orderNumber,
      stopsCount: parentOrders.stopsCount,
      totalDriverPayStoresPiasters: parentOrders.totalDriverPayStoresPiasters,
      addressSnapshot: parentOrders.addressSnapshot,
      createdAt: parentOrders.createdAt,
    })
    .from(parentOrders)
    .where(
      and(
        eq(parentOrders.status, PARENT_ORDER_STATUSES.READY_FOR_DRIVER),
        isNull(parentOrders.driverId),
      ),
    )
    .orderBy(asc(parentOrders.createdAt))
    .limit(limit)
    .offset(offset);

  return rows.map((order) => ({
    id: order.id,
    orderNumber: order.orderNumber,
    areaNameAr: orderAreaLabel(order.addressSnapshot),
    // Same number the push carries: goods minus the app's commission, summed over the stops.
    storePayPiasters: order.totalDriverPayStoresPiasters,
    storesCount: order.stopsCount,
    createdAt: order.createdAt,
  }));
}

export interface CompanyOrderFilters {
  status?: string;
  driverId?: number;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

export async function listCompanyOrders(companyId: number, filters: CompanyOrderFilters) {
  const driverIds = await listCompanyDriverIds(companyId);
  if (driverIds.length === 0) {
    return [];
  }

  const conditions = [inArray(parentOrders.driverId, driverIds)];
  if (filters.status) {
    conditions.push(eq(parentOrders.status, filters.status));
  }
  // Already scoped to this company's drivers above, so another company's id simply matches nothing.
  if (filters.driverId !== undefined) {
    conditions.push(eq(parentOrders.driverId, filters.driverId));
  }
  if (filters.from) {
    conditions.push(gte(parentOrders.createdAt, filters.from));
  }
  if (filters.to) {
    conditions.push(lt(parentOrders.createdAt, filters.to));
  }

  const rows = await db
    .select({
      id: parentOrders.id,
      orderNumber: parentOrders.orderNumber,
      status: parentOrders.status,
      driverId: parentOrders.driverId,
      driverName: users.name,
      stopsCount: parentOrders.stopsCount,
      subtotalPiasters: parentOrders.subtotalPiasters,
      totalCustomerDuePiasters: parentOrders.totalCustomerDuePiasters,
      totalPlatformCommissionPiasters: parentOrders.totalPlatformCommissionPiasters,
      baseDeliveryFeePiasters: parentOrders.baseDeliveryFeePiasters,
      extraStopsFeePiasters: parentOrders.extraStopsFeePiasters,
      addressSnapshot: parentOrders.addressSnapshot,
      createdAt: parentOrders.createdAt,
      deliveredAt: parentOrders.deliveredAt,
      collectionConfirmedAt: parentOrders.collectionConfirmedAt,
      hasPickedUpStops: sql<boolean>`exists (
        select 1 from order_stops picked
        where picked.parent_order_id = ${parentOrders.id}
          and picked.status in ('picked_up', 'returning', 'returned')
      )`,
    })
    .from(parentOrders)
    .leftJoin(users, eq(parentOrders.driverId, users.id))
    .where(and(...conditions))
    .orderBy(desc(parentOrders.createdAt))
    .limit(filters.limit)
    .offset(filters.offset);

  return rows.map((row) => ({
    ...row,
    deliveryFeePiasters: row.baseDeliveryFeePiasters + row.extraStopsFeePiasters,
    // The dashboard hides reassignment once the driver holds any of the goods.
    canReassign: !row.hasPickedUpStops,
  }));
}

export async function assignDriverToOrder(
  companyId: number,
  actorUserId: number,
  orderId: number,
  driverId: number,
) {
  const result = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, orderId))
      .for("update");
    if (!order) {
      throw notFound("Order not found");
    }
    if (order.driverId !== null) {
      throw conflict("Order already has a driver", "ORDER_ALREADY_ASSIGNED");
    }
    if (order.status !== PARENT_ORDER_STATUSES.READY_FOR_DRIVER) {
      throw badRequest("Order is not ready for assignment", "INVALID_ORDER_STATE");
    }

    // Nobody takes an order after he has started collecting: he may already be carrying stock.
    const [taken] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(orderStops)
      .where(
        and(
          eq(orderStops.parentOrderId, orderId),
          inArray(orderStops.status, [...GOODS_TAKEN_STOP_STATUSES]),
        ),
      );
    if ((taken?.count ?? 0) > 0) {
      throw conflict(
        "The driver has already taken goods from a store, so this order cannot be assigned again",
        "GOODS_ALREADY_PICKED_UP",
      );
    }

    const [driver] = await tx
      .select({
        id: users.id,
        name: users.name,
        isActive: users.isActive,
        isAvailable: driverProfiles.isAvailable,
      })
      .from(users)
      .leftJoin(driverProfiles, eq(driverProfiles.userId, users.id))
      .where(
        and(
          eq(users.id, driverId),
          eq(users.role, USER_ROLES.DRIVER),
          eq(users.shippingCompanyId, companyId),
        ),
      );
    if (!driver) {
      throw notFound("Driver not found for this company");
    }
    if (!driver.isActive) {
      throw badRequest("Driver is deactivated", "DRIVER_INACTIVE");
    }
    if (driver.isAvailable !== true) {
      throw conflict("Driver is not available for assignment", "DRIVER_NOT_AVAILABLE");
    }

    const now = new Date();
    const [updated] = await tx
      .update(parentOrders)
      .set({
        driverId,
        status: PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
        driverAssignedAt: now,
        driverNoPickupNotifiedAt: null,
        updatedAt: now,
      })
      .where(eq(parentOrders.id, orderId))
      .returning();

    await tx.insert(orderStatusHistory).values({
      parentOrderId: orderId,
      actorUserId,
      actorRole: USER_ROLES.SHIPPING_COMPANY,
      fromStatus: order.status,
      toStatus: PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
      note: `Assigned to driver ${driver.name}`,
    });

    const stops = await tx
      .select({ id: orderStops.id, storeId: orderStops.storeId })
      .from(orderStops)
      .where(
        and(
          eq(orderStops.parentOrderId, orderId),
          eq(orderStops.status, STOP_STATUSES.ACCEPTED),
        ),
      );

    return {
      order: updated,
      stops,
      customerId: order.customerId,
      orderNumber: order.orderNumber,
      driverName: driver.name,
    };
  });

  return result;
}

/**
 * Swaps the driver on one of the company's own orders. Allowed while the order is driver_assigned
 * or in_pickup and only before any stop is picked up: from the first pickup the driver is carrying
 * someone's stock, and the order stays with him. Pending pickup OTPs are revoked, because the codes
 * the old driver was shown must not work for the new one, and the new driver gets the same full
 * brief push as an assignment.
 */
export async function reassignCompanyOrderDriver(
  companyId: number,
  actorUserId: number,
  orderId: number,
  driverId: number,
) {
  const result = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, orderId))
      .for("update");
    if (!order) {
      throw notFound("Order not found");
    }

    const companyDriverIds = await listCompanyDriverIds(companyId);
    if (order.driverId === null || !companyDriverIds.includes(order.driverId)) {
      throw notFound("Order not found for this company");
    }
    if (order.driverId === driverId) {
      throw badRequest("This driver already has the order", "DRIVER_ALREADY_ASSIGNED");
    }

    const stops = await tx
      .select({ id: orderStops.id, status: orderStops.status })
      .from(orderStops)
      .where(eq(orderStops.parentOrderId, orderId));

    // The moment any stop is picked up the goods are in the current driver's hands. Checked before
    // the stage, so an order already carrying goods always says why.
    if (
      stops.some((stop) => (GOODS_TAKEN_STOP_STATUSES as readonly string[]).includes(stop.status))
    ) {
      throw conflict(
        "The driver has already taken goods from a store, so this order cannot be reassigned",
        "GOODS_ALREADY_PICKED_UP",
      );
    }

    if (
      order.status !== PARENT_ORDER_STATUSES.DRIVER_ASSIGNED &&
      order.status !== PARENT_ORDER_STATUSES.IN_PICKUP
    ) {
      throw badRequest("Driver cannot be reassigned in this order stage", "INVALID_ORDER_STATE");
    }

    const [driver] = await tx
      .select({
        id: users.id,
        name: users.name,
        isActive: users.isActive,
        isAvailable: driverProfiles.isAvailable,
      })
      .from(users)
      .leftJoin(driverProfiles, eq(driverProfiles.userId, users.id))
      .where(
        and(
          eq(users.id, driverId),
          eq(users.role, USER_ROLES.DRIVER),
          eq(users.shippingCompanyId, companyId),
        ),
      );
    if (!driver) {
      throw notFound("Driver not found for this company");
    }
    if (!driver.isActive) {
      throw badRequest("Driver is deactivated", "DRIVER_INACTIVE");
    }
    if (driver.isAvailable !== true) {
      throw conflict("Driver is not available for assignment", "DRIVER_NOT_AVAILABLE");
    }

    await revokePendingStopPickupOtps(
      tx,
      stops.map((stop) => stop.id),
      { onlyUnverified: true },
    );

    const now = new Date();
    const [updated] = await tx
      .update(parentOrders)
      // A reassignment is a new assignment: the clock and the nudge start again for this driver.
      .set({ driverId, driverAssignedAt: now, driverNoPickupNotifiedAt: null, updatedAt: now })
      .where(eq(parentOrders.id, orderId))
      .returning();

    await tx.insert(orderStatusHistory).values({
      parentOrderId: orderId,
      actorUserId,
      actorRole: USER_ROLES.SHIPPING_COMPANY,
      fromStatus: order.status,
      toStatus: order.status,
      note: `Reassigned from driver ${order.driverId} to ${driver.name}`,
    });

    return { order: updated, previousDriverId: order.driverId, driverName: driver.name };
  });

  await notifyDriverAssigned(orderId, driverId);
  return result;
}

/**
 * The company records that it received this order's money. It is the company's own bookkeeping: the
 * commission is outstanding from delivery either way, and nothing about a claim depends on it.
 */
export async function confirmOrderCollection(
  companyId: number,
  actorUserId: number,
  orderId: number,
) {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(parentOrders)
      .where(eq(parentOrders.id, orderId))
      .for("update");
    if (!order) {
      throw notFound("Order not found");
    }

    const driverIds = await listCompanyDriverIds(companyId);
    if (order.driverId === null || !driverIds.includes(order.driverId)) {
      throw notFound("Order not found for this company");
    }
    if (order.status !== PARENT_ORDER_STATUSES.DELIVERED) {
      throw badRequest(
        "Only a delivered order can have its collection confirmed",
        "INVALID_ORDER_STATE",
      );
    }
    if (order.collectionConfirmedAt !== null) {
      throw conflict("Collection already confirmed", "COLLECTION_ALREADY_CONFIRMED");
    }

    const [updated] = await tx
      .update(parentOrders)
      .set({
        collectionConfirmedAt: new Date(),
        collectionConfirmedBy: actorUserId,
        updatedAt: new Date(),
      })
      .where(eq(parentOrders.id, orderId))
      .returning();

    return updated;
  });
}

export async function getCompanyStats(companyId: number, from: Date, to: Date) {
  const driverIds = await listCompanyDriverIds(companyId);

  const empty = {
    period: { from, to },
    orders: { delivered: 0, returned: 0, cancelled: 0, active: 0 },
    sales: {
      grossSalesPiasters: 0,
      deliveryFeesPiasters: 0,
      commissionPiasters: 0,
      netToCompanyPiasters: 0,
    },
    returns: { stops: 0, orders: 0, goodsValuePiasters: 0, lostDeliveryFeesPiasters: 0 },
    owed: { outstandingPiasters: 0, pendingClaimPiasters: 0, settledPiasters: 0 },
  };
  if (driverIds.length === 0) {
    return empty;
  }

  const [delivered] = await db
    .select({
      orders: sql<number>`count(*)::int`,
      grossSales: sql<number>`coalesce(sum(${parentOrders.subtotalPiasters}), 0)::int`,
    })
    .from(parentOrders)
    .where(
      and(
        inArray(parentOrders.driverId, driverIds),
        eq(parentOrders.status, PARENT_ORDER_STATUSES.DELIVERED),
        gte(parentOrders.deliveredAt, from),
        lt(parentOrders.deliveredAt, to),
      ),
    );

  // The fee and the commission are read from the ledger by the company frozen on the row, on the
  // same created_at window a claim covers, so both sides of the book agree. Commission is net of the
  // reversals written when goods came back.
  const [ledgerRevenue] = await db
    .select({
      fees: sql<number>`coalesce(sum(${financialLedger.amountPiasters}) filter (where ${financialLedger.entryType} = ${LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED}), 0)::int`,
      commission: sql<number>`coalesce(sum(${financialLedger.amountPiasters}) filter (where ${financialLedger.entryType} in (${LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED}, ${LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN})), 0)::int`,
    })
    .from(financialLedger)
    .where(
      and(
        eq(financialLedger.shippingCompanyId, companyId),
        inArray(financialLedger.entryType, [
          LEDGER_ENTRY_TYPES.DELIVERY_FEE_ACCRUED,
          LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
          LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
        ]),
        gte(financialLedger.createdAt, from),
        lt(financialLedger.createdAt, to),
      ),
    );

  const effectiveReturnDate = sql`coalesce(${orderStops.returnedAt}, ${orderStops.updatedAt})`;
  const [returns] = await db
    .select({
      stops: sql<number>`count(*)::int`,
      orders: sql<number>`count(distinct ${orderStops.parentOrderId})::int`,
      goodsValue: sql<number>`coalesce(sum(${orderStops.subtotalPiasters}), 0)::int`,
    })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .where(
      and(
        inArray(parentOrders.driverId, driverIds),
        inArray(orderStops.status, [STOP_STATUSES.RETURNING, STOP_STATUSES.RETURNED]),
        gte(effectiveReturnDate, from),
        lt(effectiveReturnDate, to),
      ),
    );

  const returnedOrders = await db
    .selectDistinct({
      id: parentOrders.id,
      fee: sql<number>`(${parentOrders.baseDeliveryFeePiasters} + ${parentOrders.extraStopsFeePiasters})::int`,
    })
    .from(orderStops)
    .innerJoin(parentOrders, eq(orderStops.parentOrderId, parentOrders.id))
    .where(
      and(
        inArray(parentOrders.driverId, driverIds),
        inArray(orderStops.status, [STOP_STATUSES.RETURNING, STOP_STATUSES.RETURNED]),
        gte(effectiveReturnDate, from),
        lt(effectiveReturnDate, to),
      ),
    );

  const [cancelled] = await db
    .select({ orders: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(
        inArray(parentOrders.driverId, driverIds),
        eq(parentOrders.status, PARENT_ORDER_STATUSES.CANCELLED),
        gte(parentOrders.cancelledAt, from),
        lt(parentOrders.cancelledAt, to),
      ),
    );

  const [active] = await db
    .select({ orders: sql<number>`count(*)::int` })
    .from(parentOrders)
    .where(
      and(
        inArray(parentOrders.driverId, driverIds),
        inArray(parentOrders.status, [
          PARENT_ORDER_STATUSES.DRIVER_ASSIGNED,
          PARENT_ORDER_STATUSES.IN_PICKUP,
          PARENT_ORDER_STATUSES.OUT_FOR_DELIVERY,
          PARENT_ORDER_STATUSES.RETURNING,
        ]),
      ),
    );

  const [owed] = await db
    .select({
      accrued: sql<number>`coalesce(sum(${financialLedger.amountPiasters}), 0)::int`,
      settled: sql<number>`coalesce(sum(${financialLedger.amountPiasters}) filter (where ${financialLedger.commissionClaimId} is not null), 0)::int`,
    })
    .from(financialLedger)
    .where(
      and(
        inArray(financialLedger.entryType, [...COMMISSION_CLAIM_ENTRY_TYPES]),
        eq(financialLedger.shippingCompanyId, companyId),
      ),
    );

  const [waiting] = await db
    .select({
      amount: sql<number>`coalesce(sum(${shippingCompanyCommissionClaims.claimedAmountPiasters}), 0)::int`,
    })
    .from(shippingCompanyCommissionClaims)
    .where(
      and(
        eq(shippingCompanyCommissionClaims.shippingCompanyId, companyId),
        eq(shippingCompanyCommissionClaims.status, COMMISSION_CLAIM_STATUSES.PENDING),
      ),
    );

  const grossSalesPiasters = delivered?.grossSales ?? 0;
  const deliveryFeesPiasters = ledgerRevenue?.fees ?? 0;
  const commissionPiasters = ledgerRevenue?.commission ?? 0;
  const lostDeliveryFeesPiasters = returnedOrders.reduce((sum, r) => sum + Number(r.fee), 0);
  const settledPiasters = owed?.settled ?? 0;

  return {
    period: { from, to },
    orders: {
      delivered: delivered?.orders ?? 0,
      returned: returns?.orders ?? 0,
      cancelled: cancelled?.orders ?? 0,
      active: active?.orders ?? 0,
    },
    sales: {
      grossSalesPiasters,
      deliveryFeesPiasters,
      commissionPiasters,
      netToCompanyPiasters: deliveryFeesPiasters - commissionPiasters,
    },
    returns: {
      stops: returns?.stops ?? 0,
      orders: returns?.orders ?? 0,
      goodsValuePiasters: returns?.goodsValue ?? 0,
      lostDeliveryFeesPiasters,
    },
    owed: {
      outstandingPiasters: (owed?.accrued ?? 0) - settledPiasters,
      pendingClaimPiasters: waiting?.amount ?? 0,
      settledPiasters,
    },
  };
}
