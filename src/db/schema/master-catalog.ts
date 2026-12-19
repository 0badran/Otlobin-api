import {
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { storeCategories, stores } from "./stores.ts";

export const masterProducts = pgTable("master_products", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => storeCategories.id, { onDelete: "restrict" }),
  barcode: varchar("barcode", { length: 64 }).unique(),
  nameAr: varchar("name_ar", { length: 200 }).notNull(),
  nameEn: varchar("name_en", { length: 200 }),
  brand: varchar("brand", { length: 120 }),
  description: text("description"),
  unitType: varchar("unit_type", { length: 20 }).notNull().default("piece"),
  imageUrl: text("image_url"),
  source: varchar("source", { length: 30 }).notNull().default("admin"),
  status: varchar("status", { length: 30 }).notNull().default("approved"),
  submittedByStoreId: integer("submitted_by_store_id").references(() => stores.id, {
    onDelete: "set null",
  }),
  /** Why the admin refused this entry, who refused it and when. Cleared when it is approved. */
  rejectionReason: text("rejection_reason"),
  rejectedByUserId: integer("rejected_by_user_id"),
  rejectedAt: timestamp("rejected_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Every change an admin made to a catalogue entry before approving it. The submitter is told what
 * changed together with the approval, so the edits have to outlive the request that made them.
 */
export const masterProductReviewEdits = pgTable("master_product_review_edits", {
  id: serial("id").primaryKey(),
  masterProductId: integer("master_product_id")
    .notNull()
    .references(() => masterProducts.id, { onDelete: "cascade" }),
  editedByUserId: integer("edited_by_user_id"),
  changes: jsonb("changes").notNull().$type<MasterProductChange[]>(),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export interface MasterProductChange {
  field: string;
  from: string | null;
  to: string | null;
}

export const masterProductVariants = pgTable("master_product_variants", {
  id: serial("id").primaryKey(),
  masterProductId: integer("master_product_id")
    .notNull()
    .references(() => masterProducts.id, { onDelete: "cascade" }),
  label: varchar("label", { length: 80 }).notNull(),
  unitType: varchar("unit_type", { length: 20 }).notNull().default("piece"),
  sortOrder: integer("sort_order").notNull().default(0),
});
