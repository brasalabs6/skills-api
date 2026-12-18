import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

type BackupManifest = {
  format: "skills-api-backup-v1";
  created_at: string;
  store: "sqlite" | "postgres";
  database_file: string;
  assets_dir: string;
  files: Record<string, { sha256: string; size: number }>;
  versions: Array<{ asset_id: string; version: number; version_id: string; content_digest: string }>;
  counts: Record<string, number>;
};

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

function walkFiles(root: string, current = root): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(root, full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function writeManifest(outDir: string, manifest: BackupManifest): void {
  const body = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(outDir, "manifest.json"), body);
  writeFileSync(join(outDir, "manifest.sha256"), sha256(body) + "  manifest.json\n");
}

async function backupSqlite(dbPath: string, outDir: string): Promise<{ versions: BackupManifest["versions"]; counts: Record<string, number> }> {
  if (!existsSync(dbPath)) throw new Error("sqlite_db_missing");
  const target = join(outDir, "database.sqlite");
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    source.exec("PRAGMA busy_timeout=5000;");
    source.prepare("VACUUM INTO ?").run(target);
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    const versions = copy
      .prepare("SELECT asset_id, version, version_id, content_digest FROM ai_asset_versions ORDER BY asset_id, version")
      .all() as BackupManifest["versions"];
    const counts: Record<string, number> = {};
    for (const table of ["ai_assets", "ai_asset_versions", "ai_asset_aliases", "ai_asset_audit_logs", "event_outbox", "webhook_deliveries", "schema_migrations"]) {
      const row = copy.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
      counts[table] = Number(row.count);
    }
    return { versions, counts };
  } finally {
    copy.close();
  }
}

async function backupPostgres(databaseUrl: string, outDir: string): Promise<{ versions: BackupManifest["versions"]; counts: Record<string, number> }> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const tablesResult = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
    );
    const tables = (tablesResult.rows as Array<{ tablename: string }>)
      .map((row) => row.tablename)
      .filter((name) => name !== "schema_migrations");
    const dump: Record<string, unknown[]> = {};
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const safe = table.replace(/"/g, '""');
      const rows = await pool.query(`SELECT * FROM "${safe}" ORDER BY 1`);
      dump[table] = rows.rows;
      counts[table] = rows.rows.length;
    }
    writeFileSync(join(outDir, "database.json"), JSON.stringify(dump, null, 2) + "\n");
    const versions = (dump["ai_asset_versions"] ?? []) as BackupManifest["versions"];
    return {
      versions: versions
        .map((row) => ({
          asset_id: String((row as any).asset_id),
          version: Number((row as any).version),
          version_id: String((row as any).version_id),
          content_digest: String((row as any).content_digest),
        }))
        .sort((a, b) => (a.asset_id === b.asset_id ? a.version - b.version : a.asset_id.localeCompare(b.asset_id))),
      counts,
    };
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const storeKind = (args.store ?? process.env.SKILLS_STORE ?? "sqlite").trim().toLowerCase();
  const outDir = resolve(args.out ?? "");
  if (!args.out) throw new Error("--out required");
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error("backup_destination_not_empty");
  mkdirSync(outDir, { recursive: true });
  const assetsDir = resolve(args.assets ?? process.env.SKILLS_ASSETS_DIR ?? resolve(repoRoot, "data/assets"));

  let versions: BackupManifest["versions"];
  let counts: Record<string, number>;
  if (storeKind === "postgres") {
    const databaseUrl = args["database-url"] ?? process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error("DATABASE_URL required for postgres backup");
    ({ versions, counts } = await backupPostgres(databaseUrl, outDir));
  } else if (storeKind === "sqlite") {
    const dbPath = resolve(args.db ?? process.env.SKILLS_DB_PATH ?? resolve(repoRoot, "data/skills.sqlite"));
    ({ versions, counts } = await backupSqlite(dbPath, outDir));
  } else {
    throw new Error(`invalid_store:${storeKind}`);
  }

  const assetsOut = join(outDir, "assets");
  mkdirSync(assetsOut, { recursive: true });
  const files: BackupManifest["files"] = {};
  for (const file of walkFiles(assetsDir)) {
    const rel = relative(assetsDir, file).split("\\").join("/");
    const dest = join(assetsOut, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    const data = readFileSync(dest);
    files[`assets/${rel}`] = { sha256: sha256(data), size: statSync(dest).size };
  }
  for (const dbFile of ["database.sqlite", "database.json"]) {
    const full = join(outDir, dbFile);
    if (existsSync(full)) {
      const data = readFileSync(full);
      files[dbFile] = { sha256: sha256(data), size: statSync(full).size };
    }
  }

  const manifest: BackupManifest = {
    format: "skills-api-backup-v1",
    created_at: new Date().toISOString(),
    store: storeKind as "sqlite" | "postgres",
    database_file: storeKind === "postgres" ? "database.json" : "database.sqlite",
    assets_dir: "assets",
    files,
    versions,
    counts,
  };
  writeManifest(outDir, manifest);
  console.log(JSON.stringify({ event: "backup.completed", store: storeKind, out: outDir, versions: versions.length, files: Object.keys(files).length }));
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "backup.failed", message: String(error) }));
  process.exit(1);
});
