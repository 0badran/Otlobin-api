ALTER TABLE "master_products" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "master_products" ADD COLUMN "rejected_by_user_id" integer;--> statement-breakpoint
ALTER TABLE "master_products" ADD COLUMN "rejected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "archived_product_retention_days" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
UPDATE "products" SET "archived_at" = "updated_at" WHERE "is_archived" = true AND "archived_at" IS NULL;
