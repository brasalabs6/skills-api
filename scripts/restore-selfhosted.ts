import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { applyPostgresMigrations } from "../src/selfhosted/pg-migrate.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

type BackupManifest = {
  format: string;
  created_at: string;
  store: "sqlite" | "postgres";
  database_file: string;
  assets_dir: string;
  files: Record<string, { sha256: string; size: number }>;
  versions: Array<{ asset_id: string; version: number; version_id: string; content_digest: string }>;
  counts: Record<string, number>;
};

const RESTORE_TABLE_ORDER = [
  "organizations",
  "workspaces",
  "users",
  "workspace_members",
  "ai_assets",
  "ai_asset_versions",
  "version_write_guards",
  "ai_asset_aliases",
  "alias_write_guards",
  "ai_asset_test_cases",
  "ai_asset_test_runs",
  "ai_asset_reviews",
  "ai_asset_audit_logs",
  "ai_asset_executions",
  "service_tokens",
  "webhook_endpoints",
  "event_outbox",
  "webhook_deliveries",
  "idempotency_keys",
  "skill_files",
  "ai_asset_latest",
  "ai_asset_version_revocations",
];

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing_value:${key}`);
    out[key] = value;
    i++;
  }
  return out;
}

function loadVerifiedManifest(backupDir: string): BackupManifest {
  const manifestPath = join(backupDir, "manifest.json");
  const checksumPath = join(backupDir, "manifest.sha256");
  if (!existsSync(manifestPath) || !existsSync(checksumPath)) throw new Error("manifest_missing");
  const raw = readFileSync(manifestPath);
  const expectedLine = readFileSync(checksumPath, "utf8").trim().split(/\s+/)[0];
  if (sha256(raw) !== expectedLine) throw new Error("manifest_checksum_mismatch");
  const manifest = JSON.parse(raw.toString("utf8")) as BackupManifest;
  if (manifest.format !== "skills-api-backup-v1") throw new Error("manifest_format_invalid");
  for (const [rel, meta] of Object.entries(manifest.files)) {
    const full = join(backupDir, rel);
    if (!existsSync(full)) throw new Error(`backup_file_missing:${rel}`);
    const data = readFileSync(full);
    if (data.byteLength !== meta.size || sha256(data) !== meta.sha256) throw new Error(`backup_file_digest_mismatch:${rel}`);
  }
  return manifest;
}

function verifyVersions(rows: Array<{ asset_id: string; version: number; version_id: string; content_digest: string; definition_json?: string }>, manifest: BackupManifest): void {
  if (rows.length !== manifest.versions.length) throw new Error(`restore_version_count_mismatch:${rows.length}!=${manifest.versions.length}`);
  const sorted = [...rows].sort((a, b) => (a.asset_id === b.asset_id ? a.version - b.version : a.asset_id.localeCompare(b.asset_id)));
  for (let i = 0; i < sorted.length; i++) {
    const actual = sorted[i];
    const expected = manifest.versions[i];
    if (actual.asset_id !== expected.asset_id || actual.version !== expected.version || actual.version_id !== expected.version_id || actual.content_digest !== expected.content_digest) {
      throw new Error(`restore_version_mismatch:${expected.asset_id}@${expected.version}`);
    }
    if (actual.definition_json !== undefined && actual.content_digest !== "sha256:" + sha256(actual.definition_json)) {
      throw new Error(`restore_content_digest_mismatch:${expected.asset_id}@${expected.version}`);
    }
  }
}

function restoreAssets(backupDir: string, manifest: BackupManifest, assetsDir: string): void {
  if (existsSync(assetsDir) && readdirSync(assetsDir).length > 0) throw new Error("restore_assets_destination_not_empty");
  mkdirSync(assetsDir, { recursive: true });
  for (const rel of Object.keys(manifest.files)) {
    if (!rel.startsWith("assets/")) continue;
    const dest = join(assetsDir, rel.slice("assets/".length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(backupDir, rel), dest);
  }
}

async function restoreSqlite(backupDir: string, manifest: BackupManifest, dbPath: string, assetsDir: string): Promise<void> {
  if (existsSync(dbPath) && statSync(dbPath).size > 0) throw new Error("restore_db_destination_not_empty");
  mkdirSync(dirname(dbPath), { recursive: true });
  copyFileSync(join(backupDir, manifest.database_file), dbPath);
  restoreAssets(backupDir, manifest, assetsDir);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT asset_id, version, version_id, content_digest, definition_json FROM ai_asset_versions ORDER BY asset_id, version")
      .all() as Array<{ asset_id: string; version: number; version_id: string; content_digest: string; definition_json: string }>;
    verifyVersions(rows, manifest);
  } finally {
    db.close();
  }
}

async function restorePostgres(backupDir: string, manifest: BackupManifest, databaseUrl: string, assetsDir: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const existing = await pool.query("SELECT COUNT(*) AS count FROM pg_tables WHERE schemaname='public'");
    if (Number((existing.rows[0] as { count: number }).count) > 0) throw new Error("restore_db_destination_not_empty");
    await applyPostgresMigrations(pool, resolve(repoRoot, "migrations/postgres"));
    const dump = JSON.parse(readFileSync(join(backupDir, manifest.database_file), "utf8")) as Record<string, Array<Record<string, unknown>>>;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const table of RESTORE_TABLE_ORDER) {
        const rows = dump[table];
        if (!rows || !rows.length) continue;
        await client.query(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
        const columns = Object.keys(rows[0]);
        const colList = columns.map((c) => `"${c.replace(/"/g, '""')}"`).join(",");
        for (const row of rows) {
          const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(",");
          await client.query(`INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`, columns.map((c) => row[c]));
        }
        await client.query(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* transaction already closed */
      }
      throw error;
    } finally {
      client.release();
    }
    if (dump["ai_asset_test_runs"]?.length) {
      await pool.query("SELECT setval(pg_get_serial_sequence('ai_asset_test_runs','seq'), COALESCE((SELECT MAX(seq) FROM ai_asset_test_runs), 1))");
    }
    restoreAssets(backupDir, manifest, assetsDir);
    const rows = await pool.query("SELECT asset_id, version, version_id, content_digest, definition_json FROM ai_asset_versions ORDER BY asset_id, version");
    verifyVersions(rows.rows as Array<{ asset_id: string; version: number; version_id: string; content_digest: string; definition_json: string }>, manifest);
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from) throw new Error("--from required");
  const backupDir = resolve(args.from);
  const manifest = loadVerifiedManifest(backupDir);
  const storeKind = (args.store ?? manifest.store).trim().toLowerCase();
  const assetsDir = resolve(args.assets ?? process.env.SKILLS_ASSETS_DIR ?? resolve(repoRoot, "data/assets"));
  if (storeKind === "sqlite") {
    const dbPath = resolve(args.db ?? process.env.SKILLS_DB_PATH ?? resolve(repoRoot, "data/skills.sqlite"));
    await restoreSqlite(backupDir, manifest, dbPath, assetsDir);
  } else if (storeKind === "postgres") {
    const databaseUrl = args["database-url"] ?? process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error("DATABASE_URL required for postgres restore");
    await restorePostgres(backupDir, manifest, databaseUrl, assetsDir);
  } else {
    throw new Error(`invalid_store:${storeKind}`);
  }
  console.log(JSON.stringify({ event: "restore.completed", store: storeKind, versions: manifest.versions.length, files: Object.keys(manifest.files).length }));
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "restore.failed", message: String(error) }));
  process.exit(1);
});
