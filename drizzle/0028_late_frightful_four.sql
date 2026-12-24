DROP INDEX "order_item_substitutions_pending_idx";--> statement-breakpoint
ALTER TABLE "order_item_substitutions" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "order_item_substitutions" DROP COLUMN "expires_at";--> statement-breakpoint
ALTER TABLE "platform_settings" DROP COLUMN "substitution_decision_minutes";