import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SqliteD1 } from "./sqlite-d1.ts";

export function applyMigrations(db: SqliteD1, dir: string): number {
  const raw = db.rawDb();
  raw.exec("CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  const applied = new Set((raw.prepare("SELECT name FROM schema_migrations").all() as any[]).map((row) => String(row.name)));
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    raw.exec("BEGIN IMMEDIATE");
    try {
      raw.exec(sql);
      raw.prepare("INSERT INTO schema_migrations(name) VALUES(?)").run(file);
      raw.exec("COMMIT");
    } catch (error) {
      try {
        raw.exec("ROLLBACK");
      } catch {
        /* transaction already closed */
      }
      throw error;
    }
  }
  const count = raw.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number };
  return Number(count.count);
}
