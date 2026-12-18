import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import pg from "pg";
import { applyPostgresMigrations } from "../src/selfhosted/pg-migrate.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = resolve(repoRoot, "migrations/postgres");
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error(JSON.stringify({ event: "postgres.migration_error", message: "DATABASE_URL required" }));
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
try {
  const applied = await applyPostgresMigrations(pool, migrationsDir);
  console.log(JSON.stringify({ event: "postgres.migrated", migrations: applied }));
} catch (error) {
  console.error(JSON.stringify({ event: "postgres.migration_error", message: String(error) }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
