ALTER TABLE "parent_orders" ADD COLUMN "driver_assigned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "parent_orders" ADD COLUMN "driver_no_pickup_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "driver_pickup_nudge_minutes" integer DEFAULT 20 NOT NULL;