ALTER TABLE "order_issues" ADD COLUMN "admin_reply" text;--> statement-breakpoint
ALTER TABLE "order_issues" ADD COLUMN "replied_at" timestamp with time zone;