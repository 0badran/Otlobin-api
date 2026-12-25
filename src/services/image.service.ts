import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata } from "sharp";
import { env } from "../config/env.ts";
import { badRequest } from "../utils/errors.ts";

export interface SaveCompressedImageOptions {
  /** Optional deterministic basename (without extension). Sanitized to [a-zA-Z0-9_-]. */
  fixedBaseName?: string;
}

/**
 * Resolves a public `/uploads/...` URL to an absolute path strictly inside UPLOAD_DIR.
 * Returns null if the URL is invalid or attempts path traversal.
 */
function resolveUploadedFilePath(publicUrl: string | null | undefined): string | null {
  if (!publicUrl || !publicUrl.startsWith("/uploads/")) return null;

  const uploadRoot = path.resolve(env.UPLOAD_DIR);
  const relativePath = publicUrl.slice("/uploads/".length);
  const filePath = path.resolve(uploadRoot, relativePath);

  if (!filePath.startsWith(uploadRoot + path.sep)) return null;
  return filePath;
}

/**
 * Checks whether a previously uploaded file exists on disk under UPLOAD_DIR.
 */
export async function uploadedFileExists(publicUrl: string | null | undefined): Promise<boolean> {
  const filePath = resolveUploadedFilePath(publicUrl);
  if (!filePath) return false;

  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures UPLOAD_DIR exists, validates image integrity via sharp metadata,
 * compresses to WebP, and writes to disk outside the code directory.
 */
export async function saveCompressedImage(
  buffer: Buffer,
  subFolder: "products" | "issues" | "categories" | "stores" | "drivers" | "banners" = "products",
  options?: SaveCompressedImageOptions,
): Promise<string> {
  let metadata: Metadata;
  try {
    metadata = await sharp(buffer).metadata();
  } catch {
    throw badRequest("ملف الصورة غير صالح أو تالف", "INVALID_IMAGE");
  }

  if (!metadata.format || !["jpeg", "jpg", "png", "webp"].includes(metadata.format)) {
    throw badRequest("يُسمح فقط برفع صور بصيغة JPEG أو PNG أو WebP", "UNSUPPORTED_IMAGE_FORMAT");
  }

  const targetDir = path.join(env.UPLOAD_DIR, subFolder);
  await fs.mkdir(targetDir, { recursive: true });

  const sanitizedFixed = options?.fixedBaseName?.replace(/[^a-zA-Z0-9_-]/g, "") ?? "";
  const filename = sanitizedFixed
    ? `${sanitizedFixed}.webp`
    : `${Date.now()}-${crypto.randomUUID()}.webp`;
  const outputPath = path.join(targetDir, filename);

  if (sanitizedFixed) {
    const tmpPath = path.join(targetDir, `.${filename}.${crypto.randomUUID()}.tmp`);
    try {
      await sharp(buffer)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(tmpPath);
      await fs.rename(tmpPath, outputPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  } else {
    await sharp(buffer)
      .rotate()
      .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(outputPath);
  }

  return `/uploads/${subFolder}/${filename}`;
}

/**
 * Safely deletes a previously uploaded file under UPLOAD_DIR, ignoring missing files.
 */
export async function deleteUploadedFile(publicUrl: string | null | undefined): Promise<void> {
  const filePath = resolveUploadedFilePath(publicUrl);
  if (!filePath) return;

  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}
