import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import { products } from "../db/schema/index.ts";
import { logger } from "../services/notification.service.ts";
import { getPlatformSettingsRow } from "../services/cart-pricing.service.ts";

export interface PurgedProduct {
  id: number;
  storeId: number;
  name: string;
  archivedAt: Date | null;
}

export interface PurgeResult {
  retentionDays: number;
  purged: PurgedProduct[];
}

/**
 * Removes the store products that have been archived longer than the retention window.
 *
 * The row is deleted for real, and that is safe because nothing in an order depends on it:
 * order_items.product_id and order_item_substitutions.substitute_product_id are ON DELETE SET NULL,
 * and every order line carries its own snapshot of the name, the unit, the price and the commission
 * rate, so a past order keeps reading exactly as it was charged. The product's variants, its images
 * and any cart line still holding it are removed with it, by cascade.
 *
 * A soft delete would have meant a filter on every catalogue query for the rest of the project's
 * life, in exchange for keeping a row that nothing reads. The history it would have protected is
 * already on the order.
 */
export async function purgeArchivedProducts(now: Date = new Date()): Promise<PurgeResult> {
  const settings = await getPlatformSettingsRow();
  const retentionDays = settings.archivedProductRetentionDays;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);

  const expired = await db
    .select({
      id: products.id,
      storeId: products.storeId,
      name: products.name,
      archivedAt: products.archivedAt,
    })
    .from(products)
    .where(
      and(
        eq(products.isArchived, true),
        lte(products.archivedAt, cutoff),
        // A product archived before the clock existed is stamped by the migration; this guards the
        // rows that somehow still have no stamp, so nothing is deleted without a recorded archive date.
        sql`${products.archivedAt} is not null`,
      ),
    );

  if (expired.length === 0) {
    return { retentionDays, purged: [] };
  }

  await db.delete(products).where(
    inArray(
      products.id,
      expired.map((row) => row.id),
    ),
  );

  logger.info(
    { count: expired.length, retentionDays },
    "Archived store products past the retention window were removed",
  );

  return { retentionDays, purged: expired };
}

let intervalHandle: NodeJS.Timeout | null = null;

/**
 * Hourly tick over a clock measured in days. A restart cannot lose a product or purge one twice:
 * the criterion is the stored archive date, not how long this process has been running.
 */
export function startArchivedProductPurgeJob(intervalMs = 60 * 60 * 1000): void {
  if (intervalHandle) {
    return;
  }
  intervalHandle = setInterval(() => {
    purgeArchivedProducts().catch((err) => {
      logger.error({ err }, "Archived product purge failed");
    });
  }, intervalMs);
}

export function stopArchivedProductPurgeJob(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
