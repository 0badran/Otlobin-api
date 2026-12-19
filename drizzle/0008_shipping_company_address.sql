CREATE TABLE "shipping_company_profiles" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"governorate" varchar(40),
	"city" varchar(120),
	"address_text" varchar(255),
	"lat" double precision,
	"lng" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipping_company_profiles_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "shipping_company_profiles_coords_paired" CHECK (("shipping_company_profiles"."lat" IS NULL) = ("shipping_company_profiles"."lng" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "shipping_company_profiles" ADD CONSTRAINT "shipping_company_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;