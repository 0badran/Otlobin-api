import type { orderIssues, orderItems, orderStops, parentOrders } from "../db/schema/index.ts";
import type { CartPreviewResult, StoreGroupPreview } from "./cart-pricing.service.ts";
import { formatCancelReasonAr } from "./notification.service.ts";
import { getCustomerDisplayStatus } from "./order-lifecycle.service.ts";

type ParentOrderRow = typeof parentOrders.$inferSelect;
type OrderStopRow = typeof orderStops.$inferSelect;
type OrderItemRow = typeof orderItems.$inferSelect;
type OrderIssueRow = typeof orderIssues.$inferSelect;
type StoreGroupItemPreview = StoreGroupPreview["items"][number];

/**
 * What the customer app is allowed to see, written out field by field.
 *
 * The rows carry the platform's own numbers next to the customer's: the commission it earns, what
 * the driver pays the store, the store's answer deadline, the reminders that were sent to it and the
 * reason code behind a cancellation. None of that is the customer's business, and a spread of the
 * row hands all of it over the moment a column is added. These views name every field instead, so a
 * new internal column stays internal until someone decides otherwise.
 */

export function customerOrderView(order: ParentOrderRow) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    // The parent status is the delivery side's own state, and awaiting_stores is the first of them.
    // The customer's status is displayStatus, and it is the only one he is given.
    displayStatus: getCustomerDisplayStatus(order.status),
    substitutionPreference: order.substitutionPreference,
    stopsCount: order.stopsCount,
    originalSubtotalPiasters: order.originalSubtotalPiasters,
    subtotalPiasters: order.subtotalPiasters,
    baseDeliveryFeePiasters: order.baseDeliveryFeePiasters,
    extraStopsFeePiasters: order.extraStopsFeePiasters,
    appliedDebtPiasters: order.appliedDebtPiasters,
    totalCustomerDuePiasters: order.totalCustomerDuePiasters,
    estimatedDeliveryAt: order.estimatedDeliveryAt,
    deliveredAt: order.deliveredAt,
    customerConfirmedAt: order.customerConfirmedAt,
    cancelledAt: order.cancelledAt,
    cancelReason: order.cancelReason ? formatCancelReasonAr(order.cancelReason) : null,
    deliveryZoneId: order.deliveryZoneId,
    deliveryAreaId: order.deliveryAreaId,
    addressSnapshot: order.addressSnapshot,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export function customerStopView(stop: OrderStopRow) {
  return {
    id: stop.id,
    parentOrderId: stop.parentOrderId,
    storeId: stop.storeId,
    stopCode: stop.stopCode,
    sequenceOrder: stop.sequenceOrder,
    status: stop.status,
    originalSubtotalPiasters: stop.originalSubtotalPiasters,
    subtotalPiasters: stop.subtotalPiasters,
    cancelReason: stop.cancelReason ? formatCancelReasonAr(stop.cancelReason) : null,
    respondedAt: stop.respondedAt,
    driverArrivedAt: stop.driverArrivedAt,
    pickedUpAt: stop.pickedUpAt,
    returnedAt: stop.returnedAt,
    createdAt: stop.createdAt,
    updatedAt: stop.updatedAt,
  };
}

export function customerItemView(item: OrderItemRow, variantCount: number | null = null) {
  return {
    id: item.id,
    orderStopId: item.orderStopId,
    productId: item.productId,
    variantId: item.variantId,
    masterProductIdSnapshot: item.masterProductIdSnapshot,
    barcodeSnapshot: item.barcodeSnapshot,
    productNameSnapshot: item.productNameSnapshot,
    variantLabelSnapshot: item.variantLabelSnapshot,
    variantCount,
    unitTypeSnapshot: item.unitTypeSnapshot,
    quantity: item.quantity,
    notes: item.notes,
    unitPricePiasters: item.unitPricePiasters,
    finalUnitPricePiasters: item.finalUnitPricePiasters,
    totalPricePiasters: item.totalPricePiasters,
    isRemovedByStore: item.isRemovedByStore,
    isSubstituted: item.isSubstituted,
  };
}

/**
 * A complaint the customer raised, with the admin's answer. The internal note, who resolved it and
 * which customer raised it stay inside the API.
 */
export function customerIssueView(issue: OrderIssueRow, orderNumber?: string) {
  return {
    id: issue.id,
    orderId: issue.parentOrderId,
    orderNumber: orderNumber ?? null,
    orderStopId: issue.orderStopId,
    issueType: issue.issueType,
    description: issue.description,
    photoUrl: issue.photoUrl,
    status: issue.status,
    adminReply: issue.adminReply,
    repliedAt: issue.repliedAt,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
  };
}

function customerStoreGroupView(group: StoreGroupPreview) {
  return {
    storeId: group.storeId,
    storeName: group.storeName,
    categoryId: group.categoryId,
    isCurrentlyOpen: group.isCurrentlyOpen,
    hasUnavailableItems: group.hasUnavailableItems,
    subtotalPiasters: group.subtotalPiasters,
    items: group.items.map((item: StoreGroupItemPreview) => ({
      cartItemId: item.cartItemId,
      productId: item.productId,
      variantId: item.variantId,
      masterProductId: item.masterProductId,
      barcode: item.barcode,
      productName: item.productName,
      variantLabel: item.variantLabel,
      variantCount: item.variantCount,
      unitType: item.unitType,
      quantity: item.quantity,
      notes: item.notes,
      unitPricePiasters: item.unitPricePiasters,
      finalUnitPricePiasters: item.finalUnitPricePiasters,
      totalPricePiasters: item.totalPricePiasters,
      isAvailable: item.isAvailable,
      unavailableReason: item.unavailableReason,
      unavailableMessage: item.unavailableMessage,
      imageUrl: item.imageUrl,
    })),
  };
}

export function customerCartView(preview: CartPreviewResult) {
  return {
    cartId: preview.cartId,
    stores: preview.stores.map(customerStoreGroupView),
    hasUnavailableItems: preview.hasUnavailableItems,
    stopsCount: preview.stopsCount,
    subtotalPiasters: preview.subtotalPiasters,
    deliveryFeeBreakdown: preview.deliveryFeeBreakdown,
    appliedDebtPiasters: preview.appliedDebtPiasters,
    totalCustomerDuePiasters: preview.totalCustomerDuePiasters,
    estimatedMinutes: preview.estimatedMinutes,
    minOrderCheck: preview.minOrderCheck,
    maxOrderCheck: preview.maxOrderCheck,
  };
}
