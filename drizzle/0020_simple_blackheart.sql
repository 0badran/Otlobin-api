-- One rating per order target, and a checkout retry key.
--
-- Pre-check to run before migrating: the two unique indexes below only accept one store rating and
-- one driver rating per order. If either query returns a row, that order already holds more than one
-- rating for that target and the index cannot be built. Delete or merge the extra rows first (keep
-- the newest rating), otherwise this migration stops with an error and changes nothing.
--
--   SELECT "parent_order_id", "store_id", count(*) FROM "order_ratings" WHERE "target_type" = 'store' GROUP BY 1, 2 HAVING count(*) > 1;
--   SELECT "parent_order_id", "driver_id", count(*) FROM "order_ratings" WHERE "target_type" = 'driver' GROUP BY 1, 2 HAVING count(*) > 1;

DO $$
DECLARE
  duplicate_store_ratings integer;
  duplicate_driver_ratings integer;
BEGIN
  SELECT count(*) INTO duplicate_store_ratings
  FROM (
    SELECT 1
    FROM "order_ratings"
    WHERE "target_type" = 'store'
    GROUP BY "parent_order_id", "store_id"
    HAVING count(*) > 1
  ) AS duplicates;

  SELECT count(*) INTO duplicate_driver_ratings
  FROM (
    SELECT 1
    FROM "order_ratings"
    WHERE "target_type" = 'driver'
    GROUP BY "parent_order_id", "driver_id"
    HAVING count(*) > 1
  ) AS duplicates;

  IF duplicate_store_ratings > 0 OR duplicate_driver_ratings > 0 THEN
    RAISE EXCEPTION
      'Cannot add the one-rating-per-order indexes: % order(s) have more than one store rating and % order(s) have more than one driver rating. Keep one row per order and target, then run the migration again.',
      duplicate_store_ratings,
      duplicate_driver_ratings;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN IF NOT EXISTS "idempotency_key" varchar(100);
--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN IF NOT EXISTS "idempotency_payload" jsonb;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "parent_orders_customer_idempotency_idx" ON "parent_orders" USING btree ("customer_id","idempotency_key") WHERE "parent_orders"."idempotency_key" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_ratings_order_store_idx" ON "order_ratings" USING btree ("parent_order_id","store_id") WHERE "order_ratings"."target_type" = 'store';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_ratings_order_driver_idx" ON "order_ratings" USING btree ("parent_order_id","driver_id") WHERE "order_ratings"."target_type" = 'driver';
