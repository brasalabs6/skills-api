import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { SqliteD1 } from "../src/selfhosted/sqlite-d1.ts";
import { applyMigrations } from "../src/selfhosted/migrate.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = resolve(repoRoot, "migrations");
const dbPath = resolve(process.env.SKILLS_DB_PATH ?? resolve(repoRoot, "data/skills.sqlite"));

mkdirSync(dirname(dbPath), { recursive: true });
const db = new SqliteD1(dbPath);
try {
  const applied = applyMigrations(db, migrationsDir);
  console.log(JSON.stringify({ event: "selfhosted.migrated", dbPath, migrations: applied }));
} finally {
  db.close();
}
