import { env } from "../config/env.ts";
import { saveCompressedImage, uploadedFileExists } from "./image.service.ts";

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/;
const UNTRANSLATED_TAG_RE = /^[a-z]{2,3}:/i;
const QUANTITY_UNIT_RE = /^(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)$/;

const UNIT_LABELS: Record<string, string> = {
  ml: "مل",
  l: "لتر",
  cl: "سل",
  g: "جم",
  gr: "جم",
  kg: "كجم",
  mg: "مجم",
  pcs: "قطعة",
  pc: "قطعة",
  piece: "قطعة",
  pieces: "قطع",
};

function pickArabicText(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !ARABIC_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function extractArabicCategories(
  categoryTags: string[] | undefined,
  rawCategories: string | undefined,
): string[] {
  const fromTags = (categoryTags ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !UNTRANSLATED_TAG_RE.test(t) && ARABIC_CHAR_RE.test(t));

  if (fromTags.length > 0) {
    return [...new Set(fromTags)];
  }

  const fromRaw = (rawCategories ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !UNTRANSLATED_TAG_RE.test(t) && ARABIC_CHAR_RE.test(t));

  return [...new Set(fromRaw)];
}

function extractArabicBrand(
  brandTags: string[] | undefined,
  rawBrands: string | undefined,
): string | null {
  for (const tag of brandTags ?? []) {
    const trimmed = tag.trim();
    if (trimmed && !UNTRANSLATED_TAG_RE.test(trimmed) && ARABIC_CHAR_RE.test(trimmed)) {
      return trimmed;
    }
  }

  for (const part of (rawBrands ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed && ARABIC_CHAR_RE.test(trimmed)) {
      return trimmed;
    }
  }

  return null;
}

function extractArabicQuantity(
  rawQuantity: string | undefined,
  productQuantity: number | string | undefined,
  productQuantityUnit: string | undefined,
): string | null {
  const trimmed = rawQuantity?.trim();
  if (trimmed) {
    if (ARABIC_CHAR_RE.test(trimmed)) {
      return trimmed;
    }
    const match = QUANTITY_UNIT_RE.exec(trimmed);
    if (match) {
      const unitLabel = UNIT_LABELS[match[2].toLowerCase()];
      if (unitLabel) {
        return `${match[1]} ${unitLabel}`;
      }
    }
  }

  if (productQuantity !== undefined && productQuantity !== null && productQuantityUnit) {
    const numStr = String(productQuantity).trim();
    const unitLabel = UNIT_LABELS[productQuantityUnit.trim().toLowerCase()];
    if (numStr && unitLabel) {
      return `${numStr} ${unitLabel}`;
    }
  }

  return null;
}

export interface OpenFoodFactsProductMatch {
  barcode: string;
  name: string | null;
  description: string | null;
  brand: string | null;
  quantityLabel: string | null;
  categoryLabel: string | null;
  categoryLabels: string[];
  localImageUrl: string | null;
}

interface OffApiResponse {
  status?: number;
  product?: {
    product_name_ar?: string;
    abbreviated_product_name_ar?: string;
    generic_name_ar?: string;
    product_name?: string;
    brands?: string;
    brands_tags_ar?: string[];
    quantity?: string;
    product_quantity?: number | string;
    product_quantity_unit?: string;
    categories?: string;
    categories_tags_ar?: string[];
    image_front_url?: string;
    image_url?: string;
  };
}

/**
 * Fetches Arabic product details from Open Food Facts with strict 3.5s timeout and custom User-Agent.
 * Downloads and compresses any remote product image locally via sharp into UPLOAD_DIR.
 */
export async function lookupBarcodeOnOpenFoodFacts(
  barcode: string,
): Promise<OpenFoodFactsProductMatch | null> {
  try {
    const fields = [
      "product_name_ar",
      "abbreviated_product_name_ar",
      "generic_name_ar",
      "product_name",
      "brands",
      "brands_tags_ar",
      "quantity",
      "product_quantity",
      "product_quantity_unit",
      "categories",
      "categories_tags_ar",
      "image_front_url",
      "image_url",
    ].join(",");

    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(
      barcode,
    )}.json?lc=ar&fields=${fields}`;

    const response = await fetch(url, {
      headers: {
        "User-Agent": env.OPENFOODFACTS_USER_AGENT,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(3500),
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as OffApiResponse;
    if (data.status !== 1 || !data.product) {
      return null;
    }

    const name =
      pickArabicText(data.product.product_name_ar) ??
      pickArabicText(data.product.abbreviated_product_name_ar) ??
      pickArabicText(data.product.generic_name_ar) ??
      pickArabicText(data.product.product_name);

    const genericName = pickArabicText(data.product.generic_name_ar);
    const description = genericName && genericName !== name ? genericName : null;

    const brand = extractArabicBrand(data.product.brands_tags_ar, data.product.brands);
    const quantityLabel = extractArabicQuantity(
      data.product.quantity,
      data.product.product_quantity,
      data.product.product_quantity_unit,
    );
    const categoryLabels = extractArabicCategories(
      data.product.categories_tags_ar,
      data.product.categories,
    );
    const categoryLabel = categoryLabels.at(-1) ?? null;
    const remoteImage = data.product.image_front_url || data.product.image_url;

    if (
      !name &&
      !description &&
      !brand &&
      !quantityLabel &&
      !categoryLabel &&
      !remoteImage
    ) {
      return null;
    }

    let localImageUrl: string | null = null;
    if (remoteImage) {
      const sanitizedBarcode = barcode.replace(/[^a-zA-Z0-9_-]/g, "");
      const fixedBaseName = sanitizedBarcode ? `off-${sanitizedBarcode}` : undefined;
      const cachedPublicUrl = fixedBaseName ? `/uploads/products/${fixedBaseName}.webp` : null;

      if (cachedPublicUrl && (await uploadedFileExists(cachedPublicUrl))) {
        localImageUrl = cachedPublicUrl;
      } else {
        try {
          const imgRes = await fetch(remoteImage, {
            headers: { "User-Agent": env.OPENFOODFACTS_USER_AGENT },
            signal: AbortSignal.timeout(3500),
          });
          if (imgRes.ok) {
            const arrayBuf = await imgRes.arrayBuffer();
            if (arrayBuf.byteLength > 0 && arrayBuf.byteLength <= 5 * 1024 * 1024) {
              localImageUrl = await saveCompressedImage(
                Buffer.from(arrayBuf),
                "products",
                fixedBaseName ? { fixedBaseName } : undefined,
              );
            }
          }
        } catch {
          // Proceed without image if remote image download times out or fails.
        }
      }
    }

    if (
      !name &&
      !description &&
      !brand &&
      !quantityLabel &&
      !categoryLabel &&
      !localImageUrl
    ) {
      return null;
    }

    return {
      barcode,
      name,
      description,
      brand,
      quantityLabel,
      categoryLabel,
      categoryLabels,
      localImageUrl,
    };
  } catch {
    return null;
  }
}
