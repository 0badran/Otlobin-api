CREATE TABLE "order_item_substitutions" (
	"id" serial PRIMARY KEY NOT NULL,
	"parent_order_id" integer NOT NULL,
	"order_stop_id" integer NOT NULL,
	"order_item_id" integer NOT NULL,
	"preference" varchar(20) NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"substitute_product_id" integer,
	"substitute_variant_id" integer,
	"substitute_name_snapshot" varchar(200),
	"substitute_unit_price_piasters" integer,
	"original_unit_price_piasters" integer NOT NULL,
	"charged_unit_price_piasters" integer,
	"expires_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform_settings" ALTER COLUMN "store_sla_minutes" SET DEFAULT 3;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "is_substituted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "order_stops" ADD COLUMN "cancel_reason_code" varchar(30);--> statement-breakpoint
ALTER TABLE "order_stops" ADD COLUMN "replacement_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN "substitution_preference" varchar(20) DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "substitution_decision_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "store_replacement_attempts" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ADD CONSTRAINT "order_item_substitutions_parent_order_id_parent_orders_id_fk" FOREIGN KEY ("parent_order_id") REFERENCES "public"."parent_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ADD CONSTRAINT "order_item_substitutions_order_stop_id_order_stops_id_fk" FOREIGN KEY ("order_stop_id") REFERENCES "public"."order_stops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ADD CONSTRAINT "order_item_substitutions_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ADD CONSTRAINT "order_item_substitutions_substitute_product_id_products_id_fk" FOREIGN KEY ("substitute_product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ADD CONSTRAINT "order_item_substitutions_substitute_variant_id_product_variants_id_fk" FOREIGN KEY ("substitute_variant_id") REFERENCES "public"."product_variants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "order_item_substitutions_item_idx" ON "order_item_substitutions" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "order_item_substitutions_order_idx" ON "order_item_substitutions" USING btree ("parent_order_id");--> statement-breakpoint
CREATE INDEX "order_item_substitutions_pending_idx" ON "order_item_substitutions" USING btree ("status","expires_at");
--> statement-breakpoint
UPDATE "platform_settings" SET "store_sla_minutes" = 3 WHERE "id" = 1 AND "store_sla_minutes" = 5;
