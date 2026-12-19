ALTER TABLE "financial_ledger" ADD COLUMN "shipping_company_id" integer;--> statement-breakpoint
ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_shipping_company_id_users_id_fk" FOREIGN KEY ("shipping_company_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "financial_ledger_shipping_company_idx" ON "financial_ledger" USING btree ("shipping_company_id","created_at");--> statement-breakpoint
UPDATE "financial_ledger" AS fl
SET "shipping_company_id" = u."shipping_company_id"
FROM "parent_orders" po
JOIN "users" u ON u."id" = po."driver_id"
WHERE fl."parent_order_id" = po."id"
  AND fl."entry_type" IN ('delivery_fee_accrued', 'commission_accrued')
  AND fl."shipping_company_id" IS NULL
  AND u."shipping_company_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "weekly_settlements" DROP COLUMN "total_shipping_delivery_fee_piasters";