import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { db, pool } from "./index.ts";
import {
  deliveryAreas,
  deliveryZones,
  masterProducts,
  masterProductVariants,
  platformSettings,
  storeCategories,
  users,
} from "./schema/index.ts";
import {
  MASTER_PRODUCT_SOURCES,
  MASTER_PRODUCT_STATUSES,
  UNIT_TYPES,
  USER_ROLES,
} from "../config/constants.ts";

/**
 * Seeds initial platform settings, Nabroh/village delivery zones, the 4 starter categories,
 * starter master catalog items (including attara amount packs), and initial admin/shipping accounts.
 */
export async function seedDatabase(): Promise<void> {
  await db
    .insert(platformSettings)
    .values({
      id: 1,
      minOrderEnabled: false,
      minOrderAmountPiasters: 5000,
      maxOrderEnabled: false,
      maxOrderAmountPiasters: null,
      extraStoreFeePiasters: 1000,
      maxStoresPerOrder: 4,
      fallbackCommissionBps: 1000,
      storeSlaMinutes: 5,
      storeReplacementAttempts: 2,
      geofenceSoftMeters: 200,
      geofenceHardMeters: 3000,
      autoBanFailedCodThreshold: 2,
      showDeliveryFeeBeforeCart: true,
    })
    .onConflictDoNothing({ target: platformSettings.id });

  const existingZones = await db.select().from(deliveryZones);
  if (existingZones.length === 0) {
    const zoneSpecs = [
      {
        name: "مدينة نبروه",
        baseDeliveryFeePiasters: 1500,
        areas: [{ name: "مدينة نبروه" }],
      },
      {
        name: "قرى مركز نبروه — النطاق الأول",
        baseDeliveryFeePiasters: 4000,
        areas: [
          { name: "كفر الجنينة البحري" },
          { name: "درين" },
          { name: "العزبة الحمراء" },
        ],
      },
      {
        name: "قرى مركز نبروه — النطاق الثاني",
        baseDeliveryFeePiasters: 5000,
        areas: [
          { name: "الطيبة" },
          { name: "الدروتين" },
          { name: "نشا" },
          { name: "كفر الحصة" },
          { name: "كفر بهوت" },
          { name: "طبنوها" },
          { name: "سرسق" },
        ],
      },
      {
        name: "قرى مركز نبروه — النطاق الثالث",
        baseDeliveryFeePiasters: 6000,
        areas: [
          { name: "تيرة" },
          { name: "كفر الأبحر" },
        ],
      },
      {
        name: "قرى مركز نبروه — النطاق الرابع",
        baseDeliveryFeePiasters: 7000,
        areas: [
          { name: "طنيخ" },
          { name: "أبستو" },
        ],
      },
      {
        name: "قرى مركز نبروه — النطاق الخامس",
        baseDeliveryFeePiasters: 8000,
        areas: [
          { name: "بهوت" },
          { name: "ميت عباد" },
          { name: "بانوب" },
          { name: "كفر الدكروري" },
          { name: "أفنيش" },
          { name: "الخازندار" },
        ],
      },
    ];

    for (const spec of zoneSpecs) {
      const [zone] = await db
        .insert(deliveryZones)
        .values({
          name: spec.name,
          baseDeliveryFeePiasters: spec.baseDeliveryFeePiasters,
        })
        .returning();

      await db.insert(deliveryAreas).values(
        spec.areas.map((area) => ({
          deliveryZoneId: zone.id,
          name: area.name,
        })),
      );
    }
  }

  const starterCategories = [
    {
      slug: "bakeries",
      name: "مخابز",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 1,
    },
    {
      slug: "fruits-vegetables",
      name: "فاكهة وخضروات",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 2,
    },
    {
      slug: "supermarkets",
      name: "سوبر ماركت",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 3,
    },
    {
      slug: "attara",
      name: "عطارة",
      defaultCommissionBps: 1000,
      allowMultiStop: true,
      sortOrder: 4,
    },
  ];

  for (const cat of starterCategories) {
    await db
      .insert(storeCategories)
      .values(cat)
      .onConflictDoNothing({ target: storeCategories.slug });
  }

  const allCategories = await db.select().from(storeCategories);
  const categoryBySlug = new Map(allCategories.map((c) => [c.slug, c]));

  const attaraCategory = categoryBySlug.get("attara");
  const supermarketCategory = categoryBySlug.get("supermarkets");
  const produceCategory = categoryBySlug.get("fruits-vegetables");

  if (supermarketCategory) {
    const [inserted] = await db
      .insert(masterProducts)
      .values({
        categoryId: supermarketCategory.id,
        barcode: "6221000000001",
        name: "لبن جهينة كامل الدسم 1 لتر",
        brand: "Juhayna",
        unitType: UNIT_TYPES.PACK,
        source: MASTER_PRODUCT_SOURCES.SEED,
        status: MASTER_PRODUCT_STATUSES.APPROVED,
      })
      .onConflictDoNothing({ target: masterProducts.barcode })
      .returning();

    if (inserted) {
      await db.insert(masterProductVariants).values([
        {
          masterProductId: inserted.id,
          label: "عبوة 1 لتر",
          unitType: UNIT_TYPES.PACK,
          sortOrder: 1,
        },
      ]);
    }
  }

  if (attaraCategory) {
    const [existingPepper] = await db
      .select()
      .from(masterProducts)
      .where(eq(masterProducts.barcode, "6221000000002"));

    if (!existingPepper) {
      const [pepper] = await db
        .insert(masterProducts)
        .values({
          categoryId: attaraCategory.id,
          barcode: "6221000000002",
          name: "فلفل أسمر مطحون",
          unitType: UNIT_TYPES.AMOUNT_PACK,
          source: MASTER_PRODUCT_SOURCES.SEED,
          status: MASTER_PRODUCT_STATUSES.APPROVED,
        })
        .onConflictDoNothing({ target: masterProducts.barcode })
        .returning();

      if (pepper) {
        await db.insert(masterProductVariants).values([
          {
            masterProductId: pepper.id,
            label: "بـ 10 جنيه",
            unitType: UNIT_TYPES.AMOUNT_PACK,
            sortOrder: 1,
          },
          {
            masterProductId: pepper.id,
            label: "بـ 20 جنيه",
            unitType: UNIT_TYPES.AMOUNT_PACK,
            sortOrder: 2,
          },
          {
            masterProductId: pepper.id,
            label: "بـ 50 جنيه",
            unitType: UNIT_TYPES.AMOUNT_PACK,
            sortOrder: 3,
          },
        ]);
      }
    }
  }

  if (produceCategory) {
    const [tomatoes] = await db
      .insert(masterProducts)
      .values({
        categoryId: produceCategory.id,
        barcode: "6221000000003",
        name: "طماطم بلدي طازجة",
        unitType: UNIT_TYPES.KG,
        source: MASTER_PRODUCT_SOURCES.SEED,
        status: MASTER_PRODUCT_STATUSES.APPROVED,
      })
      .onConflictDoNothing({ target: masterProducts.barcode })
      .returning();

    if (tomatoes) {
      await db.insert(masterProductVariants).values([
        {
          masterProductId: tomatoes.id,
          label: "500 جم",
          unitType: UNIT_TYPES.GRAM,
          sortOrder: 1,
        },
        {
          masterProductId: tomatoes.id,
          label: "1 كجم",
          unitType: UNIT_TYPES.KG,
          sortOrder: 2,
        },
      ]);
    }
  }

  const adminPasswordHash = await bcrypt.hash("Admin@123456", 10);
  await db
    .insert(users)
    .values({
      phone: "01000000001",
      name: "Otlob In Admin",
      passwordHash: adminPasswordHash,
      role: USER_ROLES.ADMIN,
    })
    .onConflictDoNothing({ target: users.phone });

  const companyPasswordHash = await bcrypt.hash("Shipping@123456", 10);
  await db
    .insert(users)
    .values({
      phone: "01000000002",
      name: "Nabroh Shipping",
      companyName: "Nabroh Shipping",
      passwordHash: companyPasswordHash,
      role: USER_ROLES.SHIPPING_COMPANY,
    })
    .onConflictDoNothing({ target: users.phone });
}

if (import.meta.main) {
  seedDatabase()
    .then(async () => {
      console.log("Otlob In seed completed successfully.");
      await pool.end();
    })
    .catch(async (err) => {
      console.error("Otlob In seed failed:", err);
      await pool.end();
      process.exit(1);
    });
}
