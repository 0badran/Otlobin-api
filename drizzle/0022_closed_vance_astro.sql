-- The public support details the customer app shows. Four nullable columns with no default and no
-- constraint, so this applies to the settings row that is already there and cannot fail on it.
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "support_phone" varchar(20);
--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "support_whatsapp" varchar(20);
--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "support_email" varchar(160);
--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "terms_url" text;
