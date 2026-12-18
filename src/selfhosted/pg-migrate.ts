import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";

export const MIGRATION_LOCK_ID = 728192341;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export async function applyPostgresMigrations(pool: Pool, dir: string): Promise<number> {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_ID]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    const appliedRows = await client.query("SELECT name, checksum FROM schema_migrations");
    const applied = new Map<string, string>();
    for (const row of appliedRows.rows as Array<{ name: string; checksum: string }>) applied.set(String(row.name), String(row.checksum));
    for (const file of files) {
      const sql = readFileSync(join(dir, file), "utf8");
      const checksum = sha256(sql);
      const existing = applied.get(file);
      if (existing !== undefined) {
        if (existing !== checksum) throw new Error(`migration_checksum_mismatch:${file}`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name, checksum) VALUES($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* transaction already closed */
        }
        throw error;
      }
      applied.set(file, checksum);
    }
    const count = await client.query("SELECT COUNT(*) AS count FROM schema_migrations");
    return Number((count.rows[0] as { count: number }).count);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK_ID]);
    } catch {
      /* lock released with the session */
    }
    client.release();
  }
}
