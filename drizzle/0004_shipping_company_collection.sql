ALTER TABLE "parent_orders" ADD COLUMN "collection_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN "collection_confirmed_by" integer;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN "collection_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN "collection_approved_by" integer;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD CONSTRAINT "parent_orders_collection_confirmed_by_users_id_fk" FOREIGN KEY ("collection_confirmed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD CONSTRAINT "parent_orders_collection_approved_by_users_id_fk" FOREIGN KEY ("collection_approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;