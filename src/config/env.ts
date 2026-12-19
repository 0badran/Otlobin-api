import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_URL_TEST: z.string().min(1, "DATABASE_URL is required"),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
  UPLOAD_DIR: z.string().min(1).default("/tmp/otlob-in-uploads"),
  OPENFOODFACTS_USER_AGENT: z
    .string()
    .min(1)
    .default("OtlobIn-API/1.0 (contact@otlobin.eg)"),
  GEOCODING_BASE_URL: z.url().default("https://nominatim.openstreetmap.org"),
  GEOCODING_USER_AGENT: z.string().min(1).default("OtlobIn-API/1.0 (contact@otlobin.eg)"),
  FIREBASE_PROJECT_ID: z.string().optional().default(""),
  FIREBASE_CLIENT_EMAIL: z.string().optional().default(""),
  FIREBASE_PRIVATE_KEY: z.string().optional().default(""),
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
