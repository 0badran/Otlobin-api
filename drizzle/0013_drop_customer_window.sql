ALTER TABLE "parent_orders" DROP COLUMN "auto_resolution_mode";--> statement-breakpoint
ALTER TABLE "parent_orders" DROP COLUMN "customer_decision_expires_at";--> statement-breakpoint
ALTER TABLE "platform_settings" DROP COLUMN "customer_decision_minutes";--> statement-breakpoint
ALTER TABLE "platform_settings" DROP COLUMN "auto_proceed_min_ratio_percent";--> statement-breakpoint
ALTER TABLE "platform_settings" DROP COLUMN "require_manual_confirm_on_store_drop";