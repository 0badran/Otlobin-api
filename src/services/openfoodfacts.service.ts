import { env } from "../config/env.ts";
import { saveCompressedImage } from "./image.service.ts";

export interface OpenFoodFactsProductMatch {
  barcode: string;
  nameAr: string | null;
  nameEn: string | null;
  brand: string | null;
  quantityLabel: string | null;
  localImageUrl: string | null;
}

interface OffApiResponse {
  status?: number;
  product?: {
    product_name_ar?: string;
    product_name?: string;
    product_name_en?: string;
    brands?: string;
    quantity?: string;
    image_front_url?: string;
    image_url?: string;
  };
}

/**
 * Fetches product details from Open Food Facts with strict 3.5s timeout and custom User-Agent.
 * Downloads and compresses any remote product image locally via sharp into UPLOAD_DIR.
 */
export async function lookupBarcodeOnOpenFoodFacts(
  barcode: string,
): Promise<OpenFoodFactsProductMatch | null> {
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(
      barcode,
    )}.json?fields=product_name_ar,product_name,product_name_en,brands,quantity,image_front_url,image_url`;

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

    const nameAr = data.product.product_name_ar?.trim() || data.product.product_name?.trim() || null;
    const nameEn = data.product.product_name_en?.trim() || data.product.product_name?.trim() || null;
    const brand = data.product.brands?.split(",")[0]?.trim() || null;
    const quantityLabel = data.product.quantity?.trim() || null;

    if (!nameAr && !nameEn) {
      return null;
    }

    let localImageUrl: string | null = null;
    const remoteImage = data.product.image_front_url || data.product.image_url;
    if (remoteImage) {
      try {
        const imgRes = await fetch(remoteImage, {
          headers: { "User-Agent": env.OPENFOODFACTS_USER_AGENT },
          signal: AbortSignal.timeout(3500),
        });
        if (imgRes.ok) {
          const arrayBuf = await imgRes.arrayBuffer();
          if (arrayBuf.byteLength > 0 && arrayBuf.byteLength <= 5 * 1024 * 1024) {
            localImageUrl = await saveCompressedImage(Buffer.from(arrayBuf), "products");
          }
        }
      } catch {
        // Proceed without image if remote image download times out or fails.
      }
    }

    return {
      barcode,
      nameAr,
      nameEn,
      brand,
      quantityLabel,
      localImageUrl,
    };
  } catch {
    return null;
  }
}
