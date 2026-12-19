import { defineConfig } from "drizzle-kit";
import { env } from "./src/config/env.ts";

const url = env.NODE_ENV === "test" ? env.DATABASE_URL_TEST : env.DATABASE_URL;

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url,
  },
});
