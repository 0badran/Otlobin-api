-- A driver must belong to a shipping company, and a company that still has drivers cannot be deleted.
--
-- Pre-check to run before migrating: it lists every driver row that has no company. If it returns
-- any row, fix those rows first (assign them to a company), otherwise the CHECK below refuses to be
-- created and this migration stops with an error.
--
--   SELECT "id", "phone", "name", "is_active" FROM "users" WHERE "role" = 'driver' AND "shipping_company_id" IS NULL;

DO $$
DECLARE
  orphan_drivers integer;
BEGIN
  SELECT count(*) INTO orphan_drivers
  FROM "users"
  WHERE "role" = 'driver' AND "shipping_company_id" IS NULL;

  IF orphan_drivers > 0 THEN
    RAISE EXCEPTION
      'Cannot add constraint users_driver_requires_company: % driver row(s) have no shipping_company_id. Assign them to a company first, then run the migration again.',
      orphan_drivers;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_shipping_company_id_users_id_fk";
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'users_shipping_company_id_users_id_fk'
      AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_shipping_company_id_users_id_fk" FOREIGN KEY ("shipping_company_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'users_driver_requires_company'
      AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_driver_requires_company" CHECK ("users"."role" <> 'driver' OR "users"."shipping_company_id" IS NOT NULL);
  END IF;
END $$;
