ALTER TABLE "financial_ledger" ADD COLUMN "carry_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "financial_ledger" ADD COLUMN "carried_at" timestamp with time zone;