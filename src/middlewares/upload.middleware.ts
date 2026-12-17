import multer from "multer";
import { badRequest } from "../utils/errors.ts";

const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // Strict 5MB limit per uploaded image

/**
 * Memory-bounded upload middleware (max 5MB, jpeg/png/webp only) paired with sharp compression.
 */
export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 5,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
      cb(badRequest("Only JPEG, PNG, and WebP images are permitted", "INVALID_FILE_TYPE"));
      return;
    }
    cb(null, true);
  },
});
