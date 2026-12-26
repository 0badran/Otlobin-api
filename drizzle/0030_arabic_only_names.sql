ALTER TABLE "delivery_zones" RENAME COLUMN "name_ar" TO "name";--> statement-breakpoint
ALTER TABLE "delivery_zones" DROP COLUMN "name_en";--> statement-breakpoint
ALTER TABLE "delivery_areas" RENAME COLUMN "name_ar" TO "name";--> statement-breakpoint
ALTER TABLE "delivery_areas" DROP COLUMN "name_en";--> statement-breakpoint
ALTER TABLE "store_categories" RENAME COLUMN "name_ar" TO "name";--> statement-breakpoint
ALTER TABLE "store_categories" DROP COLUMN "name_en";--> statement-breakpoint
ALTER TABLE "store_sub_categories" RENAME COLUMN "name_ar" TO "name";--> statement-breakpoint
ALTER TABLE "master_products" RENAME COLUMN "name_ar" TO "name";--> statement-breakpoint
ALTER TABLE "master_products" DROP COLUMN "name_en";--> statement-breakpoint
UPDATE "parent_orders"
SET "address_snapshot" = ("address_snapshot" - 'areaNameAr' - 'zoneNameAr')
  || CASE WHEN "address_snapshot" ? 'areaNameAr' THEN jsonb_build_object('areaName', "address_snapshot"->'areaNameAr') ELSE '{}'::jsonb END
  || CASE WHEN "address_snapshot" ? 'zoneNameAr' THEN jsonb_build_object('zoneName', "address_snapshot"->'zoneNameAr') ELSE '{}'::jsonb END
WHERE "address_snapshot" ? 'areaNameAr' OR "address_snapshot" ? 'zoneNameAr';--> statement-breakpoint
UPDATE "master_product_review_edits"
SET "changes" = COALESCE(
  (
    SELECT jsonb_agg(
      CASE
        WHEN elem->>'field' = 'nameAr' THEN jsonb_set(elem, '{field}', '"name"'::jsonb)
        ELSE elem
      END
    )
    FROM jsonb_array_elements("changes") AS elem
    WHERE elem->>'field' <> 'nameEn'
  ),
  '[]'::jsonb
)
WHERE "changes" @> '[{"field":"nameAr"}]'::jsonb OR "changes" @> '[{"field":"nameEn"}]'::jsonb;
