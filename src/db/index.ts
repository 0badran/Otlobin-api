import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../config/env.ts";
import * as schema from "./schema/index.ts";

const url = env.NODE_ENV === "test" ? env.DATABASE_URL_TEST : env.DATABASE_URL;

export const pool = new Pool({
  connectionString: url,
  max: 20,
});

export const db = drizzle(pool, { schema });
export type Database = typeof db;
export type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | DbTransaction;
