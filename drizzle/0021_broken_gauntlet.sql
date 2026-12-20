-- The customer's own "I got it" on a delivered order. Nullable, no default and no constraint, so it
-- applies to any table that already has orders and cannot fail on existing rows.
ALTER TABLE "parent_orders" ADD COLUMN IF NOT EXISTS "customer_confirmed_at" timestamp with time zone;
