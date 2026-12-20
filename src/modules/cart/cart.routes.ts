import { and, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import {
  cartItems,
  carts,
  products,
  productVariants,
  storeCategories,
  stores,
} from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import {
  buildCartPreview,
  getOrCreateCustomerCart,
  getPlatformSettingsRow,
} from "../../services/cart-pricing.service.ts";
import { customerCartView } from "../../services/customer-view.service.ts";
import { assertMaxQtyPerOrder, isCatalogItemAvailable } from "../../services/pricing.service.ts";
import { computeStoreOpenMap } from "../../services/store-hours.service.ts";
import { badRequest, notFound } from "../../utils/errors.ts";
import {
  addCartItemBody,
  cartItemIdParam,
  getCartQuery,
  updateCartItemBody,
} from "./cart.schema.ts";

export const cartRouter = Router();

cartRouter.use(requireAuth, requireRoles(USER_ROLES.CUSTOMER));

cartRouter.get("/", validate({ query: getCartQuery }), async (req, res) => {
  const { addressId } = req.validatedQuery as z.infer<typeof getCartQuery>;
  const preview = await buildCartPreview(db, req.user!.id, addressId);
  res.json({ cart: customerCartView(preview) });
});

cartRouter.post("/items", validate({ body: addCartItemBody }), async (req, res) => {
  const { variantId, quantity, notes } = req.body as z.infer<typeof addCartItemBody>;
  const customerId = req.user!.id;
  const settings = await getPlatformSettingsRow();

  const [variantRow] = await db
    .select({
      variant: productVariants,
      product: products,
      store: stores,
      category: storeCategories,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .innerJoin(stores, eq(products.storeId, stores.id))
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(eq(productVariants.id, variantId));

  if (!variantRow) throw notFound("Product variant not found");
  const { variant, product, store, category } = variantRow;

  if (!store.isApproved) throw badRequest("Store is not available", "STORE_NOT_APPROVED");

  const openMap = await computeStoreOpenMap(db, [store]);
  if (!openMap.get(store.id)) throw badRequest("Store is currently closed", "STORE_CLOSED");

  if (!isCatalogItemAvailable(product, variant)) {
    throw badRequest("Product is currently unavailable", "PRODUCT_UNAVAILABLE");
  }

  const cart = await getOrCreateCustomerCart(db, customerId);

  const existingItems = await db
    .select({ cartItem: cartItems, allowMultiStop: storeCategories.allowMultiStop })
    .from(cartItems)
    .innerJoin(stores, eq(cartItems.storeId, stores.id))
    .innerJoin(storeCategories, eq(stores.categoryId, storeCategories.id))
    .where(eq(cartItems.cartId, cart.id));

  const existingStoreIds = new Set(existingItems.map((i) => i.cartItem.storeId));
  if (!existingStoreIds.has(store.id) && existingStoreIds.size > 0) {
    if (!category.allowMultiStop || existingItems.some((i) => !i.allowMultiStop)) {
      throw badRequest(
        "This store category cannot be combined with other stores in the same order",
        "MULTI_STOP_NOT_ALLOWED",
      );
    }
  }
  if (!existingStoreIds.has(store.id) && existingStoreIds.size >= settings.maxStoresPerOrder) {
    throw badRequest(
      `Cannot order from more than ${settings.maxStoresPerOrder} stores in one order`,
      "MAX_STORES_EXCEEDED",
    );
  }

  const existingItem = existingItems.find((i) => i.cartItem.variantId === variantId)?.cartItem;
  const newQty = (existingItem?.quantity ?? 0) + quantity;
  assertMaxQtyPerOrder(
    product.maxQtyPerOrder,
    newQty,
    `Maximum allowed quantity per order for this product is ${product.maxQtyPerOrder}`,
  );

  if (existingItem) {
    await db
      .update(cartItems)
      .set({
        quantity: newQty,
        notes: notes !== undefined ? notes : existingItem.notes,
        updatedAt: new Date(),
      })
      .where(eq(cartItems.id, existingItem.id));
  } else {
    await db.insert(cartItems).values({
      cartId: cart.id,
      storeId: store.id,
      productId: product.id,
      variantId: variant.id,
      quantity: newQty,
      notes: notes ?? null,
    });
  }

  res.status(200).json({ cart: customerCartView(await buildCartPreview(db, customerId)) });
});

cartRouter.patch(
  "/items/:itemId",
  validate({ params: cartItemIdParam, body: updateCartItemBody }),
  async (req, res) => {
    const itemId = Number(req.params.itemId);
    const { quantity, notes } = req.body as z.infer<typeof updateCartItemBody>;

    const [cart] = await db.select().from(carts).where(eq(carts.customerId, req.user!.id));
    if (!cart) throw notFound("Cart not found");

    const [item] = await db
      .select({ cartItem: cartItems, product: products })
      .from(cartItems)
      .innerJoin(products, eq(cartItems.productId, products.id))
      .where(and(eq(cartItems.id, itemId), eq(cartItems.cartId, cart.id)));
    if (!item) throw notFound("Cart item not found");

    assertMaxQtyPerOrder(item.product.maxQtyPerOrder, quantity);

    await db
      .update(cartItems)
      .set({
        quantity,
        notes: notes !== undefined ? notes : item.cartItem.notes,
        updatedAt: new Date(),
      })
      .where(eq(cartItems.id, itemId));

    res.json({ cart: customerCartView(await buildCartPreview(db, req.user!.id)) });
  },
);

cartRouter.delete("/items/:itemId", validate({ params: cartItemIdParam }), async (req, res) => {
  const itemId = Number(req.params.itemId);
  const [cart] = await db.select().from(carts).where(eq(carts.customerId, req.user!.id));
  if (!cart) throw notFound("Cart not found");

  const deleted = await db
    .delete(cartItems)
    .where(and(eq(cartItems.id, itemId), eq(cartItems.cartId, cart.id)))
    .returning();
  if (deleted.length === 0) throw notFound("Cart item not found");

  res.json({ cart: customerCartView(await buildCartPreview(db, req.user!.id)) });
});

cartRouter.delete("/", async (req, res) => {
  const [cart] = await db.select().from(carts).where(eq(carts.customerId, req.user!.id));
  if (cart) {
    await db.delete(cartItems).where(eq(cartItems.cartId, cart.id));
  }
  res.json({ cart: customerCartView(await buildCartPreview(db, req.user!.id)) });
});
