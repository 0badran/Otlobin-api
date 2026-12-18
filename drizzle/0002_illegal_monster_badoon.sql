ALTER TABLE "weekly_settlements" ALTER COLUMN "total_gross_sales_piasters" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "weekly_settlements" ALTER COLUMN "total_platform_commission_piasters" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "weekly_settlements" ALTER COLUMN "total_shipping_delivery_fee_piasters" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "weekly_settlements" ALTER COLUMN "total_customer_debt_collected_piasters" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "weekly_settlements" ALTER COLUMN "net_due_to_platform_piasters" SET DATA TYPE bigint;--> statement-breakpoint
CREATE INDEX "financial_ledger_settlement_created_idx" ON "financial_ledger" USING btree ("settlement_id","created_at");--> statement-breakpoint
ALTER TABLE "weekly_settlements" ADD CONSTRAINT "weekly_settlements_valid_period" CHECK ("weekly_settlements"."period_start" < "weekly_settlements"."period_end");--> statement-breakpoint
ALTER TABLE "weekly_settlements" ADD CONSTRAINT "weekly_settlements_no_overlap" EXCLUDE USING gist (tstzrange("period_start", "period_end", '[)') WITH &&);