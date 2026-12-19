ALTER TABLE "users" ADD COLUMN "company_name" varchar(160);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "shipping_company_id" integer;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_shipping_company_id_users_id_fk" FOREIGN KEY ("shipping_company_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "users_shipping_company_idx" ON "users" USING btree ("shipping_company_id");--> statement-breakpoint
UPDATE "users" SET "role" = 'shipping_company' WHERE "role" = 'shipping_manager';--> statement-breakpoint
UPDATE "users" SET "company_name" = "name" WHERE "role" = 'shipping_company' AND "company_name" IS NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_company_name_required" CHECK ("users"."role" <> 'shipping_company' OR "users"."company_name" IS NOT NULL);