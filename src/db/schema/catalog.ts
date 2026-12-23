import {
  boolean,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { masterProducts, masterProductVariants } from "./master-catalog.ts";
import { stores, storeSubCategories } from "./stores.ts";

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  subCategoryId: integer("sub_category_id").references(() => storeSubCategories.id, {
    onDelete: "set null",
  }),
  masterProductId: integer("master_product_id").references(() => masterProducts.id, {
    onDelete: "set null",
  }),
  name: varchar("name", { length: 200 }).notNull(),
  description: text("description"),
  unitType: varchar("unit_type", { length: 20 }).notNull().default("piece"),
  barcode: varchar("barcode", { length: 64 }),
  isAvailable: boolean("is_available").notNull().default(true),
  isArchived: boolean("is_archived").notNull().default(false),
  isFeatured: boolean("is_featured").notNull().default(false),
  featuredSortOrder: integer("featured_sort_order").notNull().default(0),
  featuredLabel: varchar("featured_label", { length: 60 }),
  /**
   * When the store archived this product. The purge clock runs from here, not from updatedAt, so a
   * later edit cannot keep a removed product alive.
   */
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  commissionBpsOverride: integer("commission_bps_override"),
  maxQtyPerOrder: integer("max_qty_per_order"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const productVariants = pgTable("product_variants", {
  id: serial("id").primaryKey(),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  masterVariantId: integer("master_variant_id").references(() => masterProductVariants.id, {
    onDelete: "set null",
  }),
  label: varchar("label", { length: 80 }).notNull(),
  unitType: varchar("unit_type", { length: 20 }).notNull().default("piece"),
  pricePiasters: integer("price_piasters").notNull(),
  discountType: varchar("discount_type", { length: 20 }).notNull().default("none"),
  discountValue: integer("discount_value").notNull().default(0),
  discountEndsAt: timestamp("discount_ends_at", { withTimezone: true }),
  isAvailable: boolean("is_available").notNull().default(true),
  isArchived: boolean("is_archived").notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
});

export const productImages = pgTable("product_images", {
  id: serial("id").primaryKey(),
  productId: integer("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  imageUrl: text("image_url").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
});
