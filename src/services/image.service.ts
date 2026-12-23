import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata } from "sharp";
import { env } from "../config/env.ts";
import { badRequest } from "../utils/errors.ts";

/**
 * Ensures UPLOAD_DIR exists, validates image integrity via sharp metadata,
 * compresses to WebP, and writes to disk outside the code directory.
 */
export async function saveCompressedImage(
  buffer: Buffer,
  subFolder: "products" | "issues" | "categories" | "stores" | "drivers" | "banners" = "products",
): Promise<string> {
  let metadata: Metadata;
  try {
    metadata = await sharp(buffer).metadata();
  } catch {
    throw badRequest("Invalid or corrupted image file", "INVALID_IMAGE");
  }

  if (!metadata.format || !["jpeg", "jpg", "png", "webp"].includes(metadata.format)) {
    throw badRequest("Only JPEG, PNG, and WebP images are allowed", "UNSUPPORTED_IMAGE_FORMAT");
  }

  const targetDir = path.join(env.UPLOAD_DIR, subFolder);
  await fs.mkdir(targetDir, { recursive: true });

  const filename = `${Date.now()}-${crypto.randomUUID()}.webp`;
  const outputPath = path.join(targetDir, filename);

  await sharp(buffer)
    .rotate()
    .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .toFile(outputPath);

  return `/uploads/${subFolder}/${filename}`;
}

/**
 * Safely deletes a previously uploaded file under UPLOAD_DIR, ignoring missing files.
 */
export async function deleteUploadedFile(publicUrl: string | null | undefined): Promise<void> {
  if (!publicUrl || !publicUrl.startsWith("/uploads/")) return;

  const uploadRoot = path.resolve(env.UPLOAD_DIR);
  const relativePath = publicUrl.slice("/uploads/".length);
  const filePath = path.resolve(uploadRoot, relativePath);

  if (!filePath.startsWith(uploadRoot + path.sep)) return;

  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}
