ALTER TABLE "device_tokens" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "cover_url" text;--> statement-breakpoint
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_session_id_refresh_tokens_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."refresh_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "store_users_store_id_idx" ON "store_users" USING btree ("store_id");--> statement-breakpoint
ALTER TABLE "store_users" ADD CONSTRAINT "store_users_owner_only_check" CHECK ("store_users"."staff_role" = 'owner');