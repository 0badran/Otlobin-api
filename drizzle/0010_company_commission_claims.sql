CREATE TABLE "shipping_company_commission_claims" (
	"id" serial PRIMARY KEY NOT NULL,
	"shipping_company_id" integer NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"claimed_amount_piasters" integer NOT NULL,
	"entry_count" integer NOT NULL,
	"ledger_watermark_id" integer NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"reference_note" text,
	"submitted_by" integer NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_by" integer,
	"reviewed_at" timestamp with time zone,
	"rejection_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipping_company_commission_claims_valid_period" CHECK ("shipping_company_commission_claims"."period_start" < "shipping_company_commission_claims"."period_end")
);
--> statement-breakpoint
ALTER TABLE "financial_ledger" ADD COLUMN "commission_claim_id" integer;--> statement-breakpoint
ALTER TABLE "shipping_company_commission_claims" ADD CONSTRAINT "shipping_company_commission_claims_shipping_company_id_users_id_fk" FOREIGN KEY ("shipping_company_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipping_company_commission_claims" ADD CONSTRAINT "shipping_company_commission_claims_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipping_company_commission_claims" ADD CONSTRAINT "shipping_company_commission_claims_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shipping_company_commission_claims_pending_uq" ON "shipping_company_commission_claims" USING btree ("shipping_company_id") WHERE "shipping_company_commission_claims"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "shipping_company_commission_claims_company_idx" ON "shipping_company_commission_claims" USING btree ("shipping_company_id","status","submitted_at");--> statement-breakpoint
ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_commission_claim_id_shipping_company_commission_claims_id_fk" FOREIGN KEY ("commission_claim_id") REFERENCES "public"."shipping_company_commission_claims"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "financial_ledger_claim_created_idx" ON "financial_ledger" USING btree ("commission_claim_id","created_at");
--> statement-breakpoint
ALTER TABLE "parent_orders" DROP CONSTRAINT "parent_orders_collection_approved_by_users_id_fk";
--> statement-breakpoint
ALTER TABLE "financial_ledger" DROP CONSTRAINT "financial_ledger_settlement_id_weekly_settlements_id_fk";
--> statement-breakpoint
DROP INDEX "financial_ledger_settlement_created_idx";
--> statement-breakpoint
ALTER TABLE "parent_orders" DROP COLUMN "collection_approved_at";
--> statement-breakpoint
ALTER TABLE "parent_orders" DROP COLUMN "collection_approved_by";
--> statement-breakpoint
ALTER TABLE "financial_ledger" DROP COLUMN "settlement_id";
--> statement-breakpoint
ALTER TABLE "financial_ledger" DROP COLUMN "carry_count";
--> statement-breakpoint
ALTER TABLE "financial_ledger" DROP COLUMN "carried_at";
--> statement-breakpoint
DROP TABLE "weekly_settlements";
