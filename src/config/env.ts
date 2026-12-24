import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  NODE_ENV: z.enum(["development", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
  UPLOAD_DIR: z.string().min(1).default("/tmp/otlob-in-uploads"),
  OPENFOODFACTS_USER_AGENT: z
    .string()
    .min(1)
    .default("OtlobIn-API/1.0 (contact@otlobin.eg)"),
  GEOCODING_BASE_URL: z.url().default("https://nominatim.openstreetmap.org"),
  GEOCODING_USER_AGENT: z.string().min(1).default("OtlobIn-API/1.0 (contact@otlobin.eg)"),
  ROUTING_BASE_URL: z.url().default("https://router.project-osrm.org"),
  ROUTING_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).default(3000),
  FIREBASE_PROJECT_ID: z.string().optional().default(""),
  FIREBASE_CLIENT_EMAIL: z.string().optional().default(""),
  FIREBASE_PRIVATE_KEY: z.string().optional().default(""),
  /** Comma-separated Google OAuth client IDs (Web / Android / iOS) accepted as `aud`. */
  GOOGLE_CLIENT_IDS: z.string().optional().default(""),
  /** Comma-separated Apple Bundle ID / Services ID values accepted as `aud`. */
  APPLE_CLIENT_IDS: z.string().optional().default(""),
  /** SMTP email sender settings (works with any SMTP provider). */
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  EMAIL_FROM: z.string().optional().default(""),
  CORS_ORIGIN: z.string().default("*"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

export function getCorsOrigin(): boolean | string[] {
  return env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN.split(",");
}
