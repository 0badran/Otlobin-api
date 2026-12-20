import { defineConfig } from "drizzle-kit";
import { env } from "./src/config/env.ts";

const url = env.DATABASE_URL;

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url,
  },
});
