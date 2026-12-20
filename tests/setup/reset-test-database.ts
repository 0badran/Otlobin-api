import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { env } from "../../src/config/env.ts";
import { pool } from "../../src/db/index.ts";
import { seedDatabase } from "../../src/db/seed.ts";

/**
 * Puts the test database back to a known empty state before a run, so a run never inherits what an
 * earlier run left behind.
 *
 * It refuses to do anything at all unless it is certain the database it is about to wipe is the test
 * one: NODE_ENV must be "test", DATABASE_URL_TEST must be set, and it must not point at the same
 * database as DATABASE_URL. A guard that is not satisfied stops the whole run before a single
 * statement is sent, because dropping a schema on the wrong database is not a mistake that can be
 * undone.
 */

function refuse(reason: string): never {
  console.error(`\nRefusing to reset the test database: ${reason}`);
  console.error("Nothing was touched.\n");
  process.exit(1);
}

if (env.NODE_ENV !== "test") {
  refuse(`NODE_ENV is "${env.NODE_ENV}", and only "test" may reset a database.`);
}

const testUrl = env.DATABASE_URL_TEST;
if (!testUrl || testUrl.trim() === "") {
  refuse("DATABASE_URL_TEST is not set.");
}

if (testUrl === env.DATABASE_URL) {
  refuse("DATABASE_URL_TEST and DATABASE_URL are the same connection string.");
}

let parsedTest: URL;
let parsedDev: URL;
try {
  parsedTest = new URL(testUrl);
  parsedDev = new URL(env.DATABASE_URL);
} catch {
  refuse("DATABASE_URL_TEST or DATABASE_URL is not a valid connection URL.");
}

const sameDatabase =
  parsedTest.hostname === parsedDev.hostname &&
  parsedTest.port === parsedDev.port &&
  parsedTest.pathname === parsedDev.pathname;
if (sameDatabase) {
  refuse("DATABASE_URL_TEST points at the same host, port and database as DATABASE_URL.");
}

const databaseName = parsedTest.pathname.replace(/^\//, "");
if (databaseName === "") {
  refuse("DATABASE_URL_TEST does not name a database.");
}

// Dropping both schemas removes the tables and drizzle's migration journal, so the migrations below
// apply from the first file rather than being skipped as already applied.
const client = new Client({ connectionString: testUrl });
try {
  await client.connect();
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.query("CREATE SCHEMA public");
} catch (error) {
  console.error("\nRefusing to continue: the test database could not be reset.");
  console.error(error instanceof Error ? error.message : error);
  console.error("Nothing was migrated or seeded.\n");
  await client.end().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}

await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
await seedDatabase();
await pool.end();

console.log(`Test database "${databaseName}" reset, migrated and seeded.`);
