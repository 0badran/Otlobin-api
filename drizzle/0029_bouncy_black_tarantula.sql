CREATE TABLE "store_join_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"category_id" integer NOT NULL,
	"name" varchar(160) NOT NULL,
	"phone" varchar(20) NOT NULL,
	"email" varchar(160),
	"address_text" varchar(255),
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"owner_name" varchar(120),
	"owner_phone" varchar(20) NOT NULL,
	"owner_password_hash" varchar(255),
	"has_default_password" boolean DEFAULT true NOT NULL,
	"notes" text,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"rejection_reason" text,
	"reviewed_by_admin_id" integer,
	"reviewed_at" timestamp with time zone,
	"created_store_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stores" ALTER COLUMN "address_text" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "email" varchar(160);--> statement-breakpoint
ALTER TABLE "store_join_requests" ADD CONSTRAINT "store_join_requests_category_id_store_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."store_categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_join_requests" ADD CONSTRAINT "store_join_requests_reviewed_by_admin_id_users_id_fk" FOREIGN KEY ("reviewed_by_admin_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_join_requests" ADD CONSTRAINT "store_join_requests_created_store_id_stores_id_fk" FOREIGN KEY ("created_store_id") REFERENCES "public"."stores"("id") ON DELETE set null ON UPDATE no action;