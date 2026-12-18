import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT } from "jose";
import pg from "pg";
import { applyPostgresMigrations } from "../src/selfhosted/pg-migrate.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const adminUrl = process.env.HUB_PG_ADMIN_URL ?? process.env.DATABASE_URL ?? "";
const jwtSecret = "pg-local-test-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const adminSub = "pg-admin";

function withDatabase(url: string, database: string): string {
  if (!url) return "";
  const parsed = new URL(url);
  parsed.pathname = "/" + database;
  return parsed.toString();
}

async function createDatabase(name: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}

async function dropDatabase(name: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

type ServerHandle = {
  proc: ChildProcessWithoutNullStreams;
  port: number;
  base: string;
  stop: () => Promise<void>;
};

async function startServer(env: Record<string, string>): Promise<ServerHandle> {
  const proc = spawn(process.execPath, ["apps/selfhosted/main.ts"], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("server start timeout: " + stderr)), 30000);
    proc.stdout.on("data", (d) => {
      buf += String(d);
      for (const line of buf.split("\n")) {
        try {
          const msg = JSON.parse(line);
          if (msg.event === "selfhosted.listening" && typeof msg.port === "number") {
            clearTimeout(timer);
            resolvePort(msg.port);
            return;
          }
        } catch {
          /* partial line */
        }
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${stderr}`));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(base + "/healthz");
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!healthy) throw new Error("healthz never became ready: " + stderr);
  return {
    proc,
    port,
    base,
    stop: async () => {
      if (proc.exitCode !== null) return;
      proc.kill("SIGTERM");
      await new Promise<void>((res) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          res();
        }, 5000);
        proc.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    },
  };
}

async function mintToken(sub: string, email: string): Promise<string> {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer("skills-api-selfhosted")
    .setAudience("skills-api")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(jwtSecret));
}

type CallResult = { status: number; headers: Headers; text: string; json: any };

async function call(
  base: string,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe.skipIf(!adminUrl)("CHG-004 PostgreSQL store adapter (Ramo 14)", () => {
  const dbName = `skills_pg_test_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const restoreDbName = `${dbName}_restore`;
  const dbUrl = withDatabase(adminUrl, dbName);
  const restoreUrl = withDatabase(adminUrl, restoreDbName);
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-pg-"));
  const assetsDir = join(tmpDir, "assets");
  const env: Record<string, string> = {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_STORE: "postgres",
    DATABASE_URL: dbUrl,
    SKILLS_ASSETS_DIR: assetsDir,
    SELFHOSTED_JWT_SECRET: jwtSecret,
    SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
    SELFHOSTED_JWT_AUDIENCE: "skills-api",
    BOOTSTRAP_ADMIN_EMAIL: adminEmail,
    APP_ENV: "test",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    LOCAL_DEV_KEY: "",
  };

  let server: ServerHandle;
  let admin: string;
  let assetId = "";
  let stableId = "";
  let v1Id = "";
  let v1Digest = "";
  let v2Id = "";
  let v2Digest = "";

  beforeAll(async () => {
    await createDatabase(dbName);
    await createDatabase(restoreDbName);
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
  }, 60000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
    await dropDatabase(restoreDbName);
    await dropDatabase(dbName);
  });

  it("boots with SKILLS_STORE=postgres, applies PG migrations and reports store in readyz", async () => {
    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.profile).toBe("selfhosted");
    expect(ready.json.checks.database).toBe("ok");
    expect(ready.json.checks.store).toBe("postgres");
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);
  });

  it("fails closed when SKILLS_STORE=postgres without DATABASE_URL", async () => {
    const result = spawnSync(process.execPath, ["apps/selfhosted/main.ts"], {
      cwd: repoRoot,
      env: { ...process.env, ...env, PORT: "0", SKILLS_STORE: "postgres", DATABASE_URL: "" },
      encoding: "utf8",
      timeout: 20000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("DATABASE_URL required");
  });

  it("rejects a second migration with a divergent checksum and is idempotent on re-run", async () => {
    const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
    try {
      const first = await applyPostgresMigrations(pool, resolve(repoRoot, "migrations/postgres"));
      const second = await applyPostgresMigrations(pool, resolve(repoRoot, "migrations/postgres"));
      expect(first).toBe(2);
      expect(second).toBe(2);
      const tamperedDir = join(tmpDir, "pg-migrations-tampered");
      spawnSync("cp", ["-r", resolve(repoRoot, "migrations/postgres"), tamperedDir]);
      writeFileSync(join(tamperedDir, "0001_init.sql"), readFileSync(join(tamperedDir, "0001_init.sql"), "utf8") + "\n-- tampered\n");
      await expect(applyPostgresMigrations(pool, tamperedDir)).rejects.toThrow(/migration_checksum_mismatch/);
    } finally {
      await pool.end();
    }
  });

  it("publishes v1/v2, enforces CAS, aliases, resolve, download digest, revoke and 410", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "pg-e2e-prompt",
        title: "PG E2E Prompt",
        description: "synthetic fixture",
        sharing_scope: "workspace",
        notes: "v1",
        definition: { content: "Hello {{name}} v1", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.version).toBe(1);
    expect(created.json.stable_id).toBe(created.json.id);
    expect(created.json.version_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.json.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    assetId = created.json.id;
    stableId = created.json.stable_id;
    v1Id = created.json.version_id;
    v1Digest = created.json.content_digest;

    const publishV1 = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/production`, {
      token: admin,
      body: { version: 1, expected_revision: 0, reason: "initial publish" },
    });
    expect(publishV1.status).toBe(200);
    expect(publishV1.json.version).toBe(1);

    const v2 = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "v2",
        expected_latest_version: 1,
        definition: { content: "Hello {{name}} v2", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(v2.status).toBe(201);
    expect(v2.json.version).toBe(2);
    expect(v2.json.content_digest).not.toBe(v1Digest);
    v2Id = v2.json.version_id;
    v2Digest = v2.json.content_digest;

    const stale = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: { notes: "stale", expected_latest_version: 1, definition: { content: "stale", variables: [] } },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("version_conflict");

    const dup = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "duplicate v2",
        expected_latest_version: 2,
        definition: { content: "Hello {{name}} v2", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(dup.status).toBe(200);
    expect(dup.json.deduplicated).toBe(true);
    expect(dup.json.version_id).toBe(v2Id);

    const staged = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/staging`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "stage v2" },
    });
    expect(staged.status).toBe(200);
    expect(staged.json.revision).toBe(1);

    const aliasConflict = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/staging`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "stale revision" },
    });
    expect(aliasConflict.status).toBe(409);
    expect(aliasConflict.json.error.code).toBe("alias_conflict");

    const resolved = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: admin,
      body: { ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.resolved_version).toBe(1);
    expect(resolved.json.version_id).toBe(v1Id);
    expect(resolved.json.content_digest).toBe(v1Digest);
    expect(resolved.json.rendered_content).toBe("Hello Ana v1");

    const dl = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: admin });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("x-content-digest")).toBe(v2Digest);
    expect(dl.headers.get("x-version-id")).toBe(v2Id);
    expect(dl.headers.get("x-stable-id")).toBe(stableId);
    expect("sha256:" + sha256Hex(dl.text)).toBe(v2Digest);

    const editor = await mintToken("editor-pg", "editor@example.test");
    const member = await call(server.base, "POST", "/v1/admin/members", {
      token: admin,
      body: { access_subject: "editor-pg", email: "editor@example.test", role: "editor" },
    });
    expect(member.status).toBe(201);
    const forbidden = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: editor,
      body: { reason: "editor cannot revoke" },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.code).toBe("permission_denied");

    const revoked = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: admin,
      body: { reason: "incident pg synthetic" },
    });
    expect(revoked.status).toBe(201);
    expect(revoked.json.version_id).toBe(v1Id);

    const dlRevoked = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=1`, { token: admin });
    expect(dlRevoked.status).toBe(410);
    expect(dlRevoked.json.error.code).toBe("version_revoked");

    const resolveRevoked = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: admin,
      body: { ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolveRevoked.status).toBe(410);

    const publishV2 = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 1, reason: "promote v2" },
    });
    expect(publishV2.status).toBe(200);
    expect(publishV2.json.version).toBe(2);
  }, 60000);

  it("enforces PostgreSQL invariants: immutability, CAS guards, RBAC, publish/rollback, audit and outbox", async () => {
    const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
    try {
      const org = "org-inv";
      const ws = "ws-inv";
      const editor = "user-editor-inv";
      const publisher = "user-publisher-inv";
      const asset = "asset-inv";
      await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Team')", [org]);
      await pool.query("INSERT INTO workspaces(id,organization_id,name) VALUES($1,$2,'Internal')", [ws, org]);
      for (const [user, role] of [[editor, "editor"], [publisher, "publisher"]]) {
        await pool.query("INSERT INTO users(id,access_subject,email) VALUES($1,$2,$3)", [user, user, user + "@example.test"]);
        await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,$3)", [ws, user, role]);
      }
      await pool.query(
        "INSERT INTO ai_assets(id,workspace_id,type,name,title,owner_user_id,sharing_scope,created_by) VALUES($1,$2,'prompt','first','First',$3,'workspace',$4)",
        [asset, ws, editor, editor],
      );
      const h1 = sha256Hex('{"content":"first"}');
      const h2 = sha256Hex('{"content":"second"}');
      const insertVersion = (id: string, version: number, json: string, hash: string) =>
        pool.query(
          "INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,created_by,version_id,content_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [id, asset, version, json, hash, editor, id, "sha256:" + hash],
        );
      await insertVersion("ver-inv-1", 1, '{"content":"first"}', h1);

      await expect(pool.query("UPDATE ai_asset_versions SET definition_hash='changed' WHERE asset_id=$1", [asset])).rejects.toThrow(/immutable_version/);
      await expect(pool.query("DELETE FROM ai_asset_versions WHERE asset_id=$1", [asset])).rejects.toThrow(/immutable_version/);
      await expect(pool.query("DELETE FROM ai_asset_audit_logs WHERE asset_id=$1", [asset])).rejects.toThrow(/immutable_audit/);
      await expect(pool.query("UPDATE ai_asset_audit_logs SET actor_id=NULL WHERE asset_id=$1", [asset])).rejects.toThrow(/immutable_audit/);
      await expect(insertVersion("ver-inv-2", 2, '{"content":"second"}', h2)).rejects.toThrow(/version_conflict/);

      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query("UPDATE ai_assets SET latest_version=2 WHERE id=$1", [asset]);
        await expect(
          tx.query(
            "INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,created_by,version_id,content_digest) VALUES($1,$2,2,$3,$4,$5,$6,$7)",
            ["ver-inv-2", asset, '{"content":"second"}', h2, editor, "ver-inv-2", "sha256:" + h2],
          ),
        ).rejects.toThrow(/version_guard_required/);
        await tx.query("ROLLBACK");
      } finally {
        tx.release();
      }

      const guard = "guard-inv";
      await pool.query("INSERT INTO version_write_guards(id,asset_id,expected_latest_version) VALUES($1,$2,1)", [guard, asset]);
      await pool.query("UPDATE ai_assets SET latest_version=2 WHERE id=$1 AND latest_version=1", [asset]);
      await insertVersion("ver-inv-2", 2, '{"content":"second"}', h2);
      await pool.query("DELETE FROM version_write_guards WHERE id=$1", [guard]);
      const count = await pool.query("SELECT COUNT(*) AS count FROM ai_asset_versions WHERE asset_id=$1", [asset]);
      expect(Number(count.rows[0].count)).toBe(2);
      await expect(
        pool.query("INSERT INTO version_write_guards(id,asset_id,expected_latest_version) VALUES($1,$2,1)", ["guard-stale", asset]),
      ).rejects.toThrow(/version_conflict/);

      await pool.query("INSERT INTO alias_write_guards(id,asset_id,alias,expected_revision) VALUES($1,$2,'staging',0)", ["ag1", asset]);
      await pool.query(
        "INSERT INTO ai_asset_aliases(id,asset_id,alias,version,revision,action,moved_by) VALUES($1,$2,'staging',2,1,'stage',$3)",
        ["alias-staging", asset, editor],
      );
      await expect(
        pool.query(
          "INSERT INTO ai_asset_aliases(id,asset_id,alias,version,revision,reason,action,moved_by) VALUES($1,$2,'production',2,1,'because','publish',$3)",
          ["alias-prod-1", asset, editor],
        ),
      ).rejects.toThrow(/permission_denied/);
      await expect(
        pool.query(
          "INSERT INTO ai_asset_aliases(id,asset_id,alias,version,revision,reason,action,moved_by) VALUES($1,$2,'production',2,1,NULL,'publish',$3)",
          ["alias-prod-2", asset, publisher],
        ),
      ).rejects.toThrow(/reason_required/);
      await pool.query("INSERT INTO alias_write_guards(id,asset_id,alias,expected_revision) VALUES($1,$2,'production',0)", ["ag2", asset]);
      await pool.query(
        "INSERT INTO ai_asset_aliases(id,asset_id,alias,version,revision,reason,action,moved_by) VALUES($1,$2,'production',2,1,'approved','publish',$3)",
        ["alias-prod", asset, publisher],
      );
      await expect(
        pool.query("INSERT INTO alias_write_guards(id,asset_id,alias,expected_revision) VALUES($1,$2,'production',0)", ["ag3", asset]),
      ).rejects.toThrow(/alias_conflict/);
      await pool.query("INSERT INTO alias_write_guards(id,asset_id,alias,expected_revision) VALUES($1,$2,'production',1)", ["ag4", asset]);
      await pool.query(
        "UPDATE ai_asset_aliases SET version=1,revision=2,reason='incident',action='rollback' WHERE asset_id=$1 AND alias='production'",
        [asset],
      );
      const rolled = await pool.query("SELECT version FROM ai_asset_aliases WHERE asset_id=$1 AND alias='production'", [asset]);
      expect(Number(rolled.rows[0].version)).toBe(1);
      const audits = await pool.query("SELECT COUNT(*) AS count FROM ai_asset_audit_logs WHERE asset_id=$1", [asset]);
      expect(Number(audits.rows[0].count)).toBeGreaterThanOrEqual(4);
      const outbox = await pool.query("SELECT COUNT(*) AS count FROM event_outbox WHERE event_type='asset.rollback'");
      expect(Number(outbox.rows[0].count)).toBe(1);

      const testCase = "case-inv";
      await pool.query(
        "INSERT INTO ai_asset_test_cases(id,asset_id,name,required_for_production,created_by) VALUES($1,$2,'quality',1,$3)",
        [testCase, asset, editor],
      );
      await pool.query(
        "INSERT INTO ai_asset_test_runs(id,asset_id,version,test_case_id,case_revision,status) VALUES($1,$2,2,$3,1,'passed')",
        ["run-1", asset, testCase],
      );
      await pool.query(
        "INSERT INTO ai_asset_test_runs(id,asset_id,version,test_case_id,case_revision,status) VALUES($1,$2,2,$3,1,'failed')",
        ["run-2", asset, testCase],
      );
      await expect(
        pool.query("UPDATE ai_asset_aliases SET version=2,revision=3,reason='retry',action='publish' WHERE asset_id=$1 AND alias='production'", [asset]),
      ).rejects.toThrow(/test_required/);
      await pool.query("UPDATE ai_assets SET status='archived' WHERE id=$1", [asset]);
      await expect(
        pool.query("UPDATE ai_asset_aliases SET version=2,revision=3,reason='restore',action='publish' WHERE asset_id=$1 AND alias='production'", [asset]),
      ).rejects.toThrow(/permission_denied/);
    } finally {
      await pool.end();
    }
  }, 60000);

  it("rejects concurrent writers on the same expected_latest_version (only one wins)", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "pg-cas-race",
        title: "PG CAS Race",
        sharing_scope: "workspace",
        definition: { content: "race {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);
    const id = created.json.id;
    const [a, b] = await Promise.all([
      call(server.base, "POST", `/v1/prompts/${id}/versions`, {
        token: admin,
        body: { expected_latest_version: 1, definition: { content: "race A {{x}}", variables: [{ name: "x", type: "string", required: true }] } },
      }),
      call(server.base, "POST", `/v1/prompts/${id}/versions`, {
        token: admin,
        body: { expected_latest_version: 1, definition: { content: "race B {{x}}", variables: [{ name: "x", type: "string", required: true }] } },
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const conflict = a.status === 409 ? a : b;
    expect(conflict.json.error.code).toBe("version_conflict");
    const versions = await call(server.base, "GET", `/v1/prompts/${id}/versions`, { token: admin });
    expect(versions.json.items).toHaveLength(2);
  }, 60000);

  it("replays Idempotency-Key and hides assets from another tenant (404)", async () => {
    const body = {
      name: "pg-idem",
      title: "PG Idem",
      sharing_scope: "workspace",
      definition: { content: "idem {{x}}", variables: [{ name: "x", type: "string", required: true }] },
    };
    const first = await call(server.base, "POST", "/v1/prompts", { token: admin, headers: { "idempotency-key": "pg-idem-1" }, body });
    expect(first.status).toBe(201);
    const replay = await call(server.base, "POST", "/v1/prompts", { token: admin, headers: { "idempotency-key": "pg-idem-1" }, body });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(first.json.id);
    const divergent = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "pg-idem-1" },
      body: { ...body, title: "Different" },
    });
    expect(divergent.status).toBe(409);
    expect(divergent.json.error.code).toBe("idempotency_conflict");

    const outsider = await mintToken("outsider-pg", "outsider@example.test");
    const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
    try {
      await pool.query("INSERT INTO organizations(id,name) VALUES('org-out-pg','Out')");
      await pool.query("INSERT INTO workspaces(id,organization_id,name) VALUES('ws-out-pg','org-out-pg','Out')");
      await pool.query("INSERT INTO users(id,access_subject,email) VALUES('user-out-pg','outsider-pg','outsider@example.test')");
      await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-out-pg','user-out-pg','admin')");
    } finally {
      await pool.end();
    }
    const me = await call(server.base, "GET", "/v1/me", { token: outsider });
    expect(me.status).toBe(200);
    expect(me.json.principal.workspace_id).toBe("ws-out-pg");
    const read = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: outsider });
    expect(read.status).toBe(404);
    expect(read.json.error.code).toBe("asset_not_found");
    const search = await call(server.base, "GET", "/v1/prompts?q=pg-e2e", { token: outsider });
    expect(search.json.items).toHaveLength(0);
  }, 60000);

  it("preserves state across restart and keeps skill assets in the filesystem bucket", async () => {
    const skill = await call(server.base, "POST", "/v1/skills", {
      token: admin,
      body: {
        name: "pg-e2e-skill",
        title: "PG Skill",
        sharing_scope: "workspace",
        definition: {
          description: "Synthetic skill for PG E2E",
          body: "Follow the guide.",
          allowed_tools: [],
          assets: { "guide.md": { text_content: "# PG guide" } },
        },
      },
    });
    expect(skill.status).toBe(201);
    const skillId = skill.json.id;

    await server.stop();
    server = await startServer(env);

    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.checks.store).toBe("postgres");
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);

    const detail = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: admin });
    expect(detail.status).toBe(200);
    expect(detail.json.latest_version).toBe(2);
    expect(detail.json.stable_id).toBe(stableId);
    const versions = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    const one = versions.json.items.find((x: any) => x.version === 1);
    const two = versions.json.items.find((x: any) => x.version === 2);
    expect(one.revoked).toBe(true);
    expect(one.content_digest).toBe(v1Digest);
    expect(two.revoked).toBe(false);
    expect(two.is_latest).toBe(true);
    expect(two.content_digest).toBe(v2Digest);
    expect(two.version_id).toBe(v2Id);

    const dl = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: admin });
    expect(dl.status).toBe(200);
    expect("sha256:" + sha256Hex(dl.text)).toBe(v2Digest);

    const resolved = await call(server.base, "POST", `/v1/skills/${skillId}/resolve`, {
      token: admin,
      body: { ref: { version: 1 } },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.definition.assets["guide.md"].text_content).toBe("# PG guide");
  }, 60000);

  it("delivers outbox webhooks on PostgreSQL through the local sweep", async () => {
    const certDir = join(tmpDir, "pg-tls");
    mkdirSync(certDir, { recursive: true });
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", join(certDir, "key.pem"),
      "-out", join(certDir, "cert.pem"),
      "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1",
    ], { encoding: "utf8" });
    expect(gen.status, gen.stderr).toBe(0);
    const receiver = spawn(process.execPath, [resolve(repoRoot, "tests/acceptance/CHG-004/helpers/webhook-receiver.mjs")], {
      env: {
        ...process.env,
        RECEIVER_CERT: join(certDir, "cert.pem"),
        RECEIVER_KEY: join(certDir, "key.pem"),
        RECEIVER_MODE: "ok",
        RECEIVER_LOG: join(tmpDir, "pg-received.jsonl"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const receiverPort = await new Promise<number>((resolvePort, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("receiver start timeout")), 15000);
        receiver.stdout.on("data", (d) => {
          buf += String(d);
          for (const line of buf.split("\n")) {
            try {
              const msg = JSON.parse(line);
              if (msg.event === "receiver.listening") {
                clearTimeout(timer);
                resolvePort(msg.port);
                return;
              }
            } catch {
              /* partial */
            }
          }
        });
      });
      await server.stop();
      server = await startServer({
        ...env,
        WEBHOOK_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
        SELFHOSTED_SWEEP_INTERVAL_MS: "150",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      });
      const created = await call(server.base, "POST", "/v1/webhooks", {
        token: admin,
        body: { url: "https://example.invalid/pg-hook", events: ["asset.published"] },
      });
      expect(created.status).toBe(201);
      const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
      try {
        await pool.query("UPDATE webhook_endpoints SET url=$1 WHERE id=$2", [`https://127.0.0.1:${receiverPort}/pg-hook`, created.json.id]);
      } finally {
        await pool.end();
      }
      const asset = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name: "pg-outbox-prompt",
          title: "PG Outbox Prompt",
          sharing_scope: "workspace",
          definition: { content: "PG outbox {{x}}", variables: [{ name: "x", type: "string", required: true }] },
        },
      });
      expect(asset.status).toBe(201);
      const published = await call(server.base, "POST", `/v1/prompts/${asset.json.id}/aliases/production`, {
        token: admin,
        body: { version: 1, expected_revision: 0, reason: "pg outbox delivery" },
      });
      expect(published.status).toBe(200);
      let delivered = false;
      for (let i = 0; i < 100; i++) {
        const deliveries = await call(server.base, "GET", "/v1/webhook-deliveries", { token: admin });
        if (deliveries.json.items.some((x: any) => x.status === "delivered" && x.url.includes(`:${receiverPort}`))) {
          delivered = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(delivered).toBe(true);
      const lines = readFileSync(join(tmpDir, "pg-received.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.some((l) => l.body.event === "asset.published" && l.body.asset_id === asset.json.id)).toBe(true);
    } finally {
      receiver.kill("SIGTERM");
    }
  }, 60000);

  it("backs up PostgreSQL + assets, restores into an empty database and refuses tampered or non-empty targets", async () => {
    const backupDir = join(tmpDir, "backup-pg");
    const backup = spawnSync(process.execPath, [
      "scripts/backup-selfhosted.ts",
      "--store", "postgres",
      "--database-url", dbUrl,
      "--assets", assetsDir,
      "--out", backupDir,
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(backup.status, backup.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
    expect(manifest.format).toBe("skills-api-backup-v1");
    expect(manifest.store).toBe("postgres");
    expect(manifest.versions.length).toBeGreaterThanOrEqual(3);
    expect(manifest.files["database.json"].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.files["assets/skill-files/sha256/" + sha256Hex("# PG guide")]).toBeTruthy();

    const restoreAssets = join(tmpDir, "restored-assets");
    const restore = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", backupDir,
      "--store", "postgres",
      "--database-url", restoreUrl,
      "--assets", restoreAssets,
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(restore.status, restore.stderr).toBe(0);
    expect(readFileSync(join(restoreAssets, "skill-files/sha256/" + sha256Hex("# PG guide")), "utf8")).toBe("# PG guide");

    const pool = new pg.Pool({ connectionString: restoreUrl, max: 1 });
    try {
      const rows = await pool.query("SELECT asset_id, version, version_id, content_digest FROM ai_asset_versions ORDER BY asset_id, version");
      expect(rows.rows.length).toBe(manifest.versions.length);
      const restoredAsset = rows.rows.find((r: any) => r.asset_id === assetId && Number(r.version) === 2);
      expect(restoredAsset.version_id).toBe(v2Id);
      expect(restoredAsset.content_digest).toBe(v2Digest);
      const outbox = await pool.query("SELECT COUNT(*) AS count FROM event_outbox");
      expect(Number(outbox.rows[0].count)).toBeGreaterThan(0);
    } finally {
      await pool.end();
    }

    const nonEmpty = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", backupDir,
      "--store", "postgres",
      "--database-url", restoreUrl,
      "--assets", join(tmpDir, "restored-assets-2"),
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(nonEmpty.status).not.toBe(0);
    expect(nonEmpty.stderr).toContain("restore_db_destination_not_empty");

    const tamperedDir = join(tmpDir, "backup-tampered");
    spawnSync("cp", ["-r", backupDir, tamperedDir]);
    const manifestPath = join(tamperedDir, "manifest.json");
    const tampered = JSON.parse(readFileSync(manifestPath, "utf8"));
    tampered.versions[0].content_digest = "sha256:" + "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(tampered, null, 2) + "\n");
    const tamperedRestore = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", tamperedDir,
      "--store", "postgres",
      "--database-url", restoreUrl,
      "--assets", join(tmpDir, "restored-assets-3"),
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(tamperedRestore.status).not.toBe(0);
    expect(tamperedRestore.stderr).toContain("manifest_checksum_mismatch");

    const tamperedFileDir = join(tmpDir, "backup-tampered-file");
    spawnSync("cp", ["-r", backupDir, tamperedFileDir]);
    const dbFile = join(tamperedFileDir, "database.json");
    writeFileSync(dbFile, readFileSync(dbFile, "utf8").replace("pg-e2e-prompt", "pg-e2e-tampered"));
    const fileRestore = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", tamperedFileDir,
      "--store", "postgres",
      "--database-url", restoreUrl,
      "--assets", join(tmpDir, "restored-assets-4"),
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(fileRestore.status).not.toBe(0);
    expect(fileRestore.stderr).toContain("backup_file_digest_mismatch");
  }, 120000);
});
