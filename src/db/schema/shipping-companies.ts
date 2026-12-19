import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  integer,
  pgTable,
  serial,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "./users.ts";

/**
 * Headquarters address of a shipping company account. Every field is optional: the admin can
 * create the company with just a name and phone and fill the address in later, and the "use my
 * current location" flow only prefills the form, the admin still reviews and may clear it.
 *
 * lat/lng are stored together or not at all (CHECK), so a pin can never be half-set.
 */
export const shippingCompanyProfiles = pgTable(
  "shipping_company_profiles",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    governorate: varchar("governorate", { length: 40 }),
    city: varchar("city", { length: 120 }),
    addressText: varchar("address_text", { length: 255 }),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "shipping_company_profiles_coords_paired",
      sql`(${table.lat} IS NULL) = (${table.lng} IS NULL)`,
    ),
  ],
);
