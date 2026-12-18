import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { SignJWT } from "jose";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const jwtSecret = "r05-local-test-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const adminSub = "admin-r05";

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
    const timer = setTimeout(() => reject(new Error("server start timeout: " + stderr)), 20000);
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
  for (let i = 0; i < 80; i++) {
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
        }, 4000);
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

describe("R05 migration upgrade path", () => {
  it("upgrades a populated 0001 database and re-runs idempotently via the runner", async () => {
    const { applyMigrations } = await import("../src/selfhosted/migrate.ts");
    const { SqliteD1 } = await import("../src/selfhosted/sqlite-d1.ts");
    const dir = mkdtempSync(join(tmpdir(), "skills-r05-mig-"));
    const dbPath = join(dir, "upgrade.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec("PRAGMA foreign_keys = ON;");
      legacy.exec(readFileSync(join(repoRoot, "migrations/0001_init.sql"), "utf8"));
      legacy.exec(
        "CREATE TABLE schema_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO schema_migrations(name) VALUES('0001_init.sql');",
      );
      legacy.exec(
        "INSERT INTO organizations VALUES('o','O'); INSERT INTO workspaces(id,organization_id,name) VALUES('w','o','W'); INSERT INTO users VALUES('u','s','e@example.test'); INSERT INTO workspace_members VALUES('w','u','admin',1);",
      );
      legacy.exec(
        "INSERT INTO ai_assets(id,workspace_id,type,name,title,sharing_scope,created_by) VALUES('a','w','prompt','n','T','workspace','u');",
      );
      legacy.exec(
        "INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,created_by) VALUES('v1','a',1,'{\"content\":\"x\"}','abcd','u');",
      );
      legacy.close();

      const db = new SqliteD1(dbPath);
      const first = applyMigrations(db, join(repoRoot, "migrations"));
      expect(first).toBe(2);
      const second = applyMigrations(db, join(repoRoot, "migrations"));
      expect(second).toBe(2);
      const row = await db
        .prepare("SELECT version_id, content_digest FROM ai_asset_versions WHERE asset_id='a' AND version=1")
        .first<any>();
      expect(row.version_id).toBe("v1");
      expect(row.content_digest).toBe("sha256:abcd");
      const latest = await db.prepare("SELECT version_id, version FROM ai_asset_latest WHERE asset_id='a'").first<any>();
      expect(latest.version_id).toBe("v1");
      expect(latest.version).toBe(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R05 skills-api self-hosted catalog E2E", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-r05-e2e-"));
  const dbPath = join(tmpDir, "skills.sqlite");
  const assetsDir = join(tmpDir, "assets");
  const env: Record<string, string> = {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_DB_PATH: dbPath,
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
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exposes distinct healthz and readyz without Cloudflare", async () => {
    const health = await call(server.base, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(health.json.status).toBe("ok");
    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.status).toBe("ready");
    expect(ready.json.profile).toBe("selfhosted");
    expect(ready.json.checks.database).toBe("ok");
    expect(ready.json.checks.storage).toBe("ok");
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);
  });

  it("rejects missing and invalid credentials", async () => {
    const missing = await call(server.base, "GET", "/v1/me");
    expect(missing.status).toBe(401);
    expect(missing.json.error.code).toBe("authentication_required");
    const invalid = await call(server.base, "GET", "/v1/me", { token: "not-a-valid-jwt" });
    expect(invalid.status).toBe(401);
  });

  it("bootstraps admin from signed self-hosted identity", async () => {
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    expect(me.status).toBe(200);
    expect(me.json.principal.role).toBe("admin");
    expect(me.json.principal.email).toBe(adminEmail);
  });

  it("publishes v1 and v2 with stable_id, version_id, content_digest and is_latest", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "r05-e2e-prompt",
        title: "R05 E2E Prompt",
        description: "synthetic fixture",
        sharing_scope: "workspace",
        notes: "v1",
        definition: {
          content: "Hello {{name}} v1",
          variables: [{ name: "name", type: "string", required: true }],
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.version).toBe(1);
    expect(created.json.stable_id).toBe(created.json.id);
    expect(created.json.version_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.json.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(created.json.is_latest).toBe(true);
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
        definition: {
          content: "Hello {{name}} v2",
          variables: [{ name: "name", type: "string", required: true }],
        },
      },
    });
    expect(v2.status).toBe(201);
    expect(v2.json.version).toBe(2);
    expect(v2.json.stable_id).toBe(stableId);
    expect(v2.json.version_id).not.toBe(v1Id);
    expect(v2.json.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(v2.json.content_digest).not.toBe(v1Digest);
    expect(v2.json.is_latest).toBe(true);
    v2Id = v2.json.version_id;
    v2Digest = v2.json.content_digest;

    const versions = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    expect(versions.status).toBe(200);
    const items = versions.json.items;
    expect(items).toHaveLength(2);
    const one = items.find((x: any) => x.version === 1);
    const two = items.find((x: any) => x.version === 2);
    expect(one.version_id).toBe(v1Id);
    expect(one.content_digest).toBe(v1Digest);
    expect(one.is_latest).toBe(false);
    expect(two.version_id).toBe(v2Id);
    expect(two.content_digest).toBe(v2Digest);
    expect(two.is_latest).toBe(true);
    expect(two.stable_id).toBe(stableId);
  });

  it("keeps v1 immutable across API and database", async () => {
    const before = await call(server.base, "GET", `/v1/prompts/${assetId}/versions/1`, { token: admin });
    expect(before.status).toBe(200);
    expect(before.json.version_id).toBe(v1Id);
    expect(before.json.content_digest).toBe(v1Digest);
    expect(before.json.definition.content).toBe("Hello {{name}} v1");

    const stale = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "stale write",
        expected_latest_version: 1,
        definition: { content: "overwrite v1", variables: [] },
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("version_conflict");

    const dup = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "duplicate v2",
        expected_latest_version: 2,
        definition: {
          content: "Hello {{name}} v2",
          variables: [{ name: "name", type: "string", required: true }],
        },
      },
    });
    expect(dup.status).toBe(200);
    expect(dup.json.deduplicated).toBe(true);
    expect(dup.json.version).toBe(2);
    expect(dup.json.version_id).toBe(v2Id);
    expect(dup.json.content_digest).toBe(v2Digest);

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    expect(() =>
      raw
        .prepare("UPDATE ai_asset_versions SET definition_json=? WHERE asset_id=? AND version=1")
        .run('{"content":"tampered","variables":[]}', assetId),
    ).toThrow(/immutable_version/);
    expect(() => raw.prepare("DELETE FROM ai_asset_versions WHERE asset_id=? AND version=1").run(assetId)).toThrow(
      /immutable_version/,
    );
    raw.close();

    const after = await call(server.base, "GET", `/v1/prompts/${assetId}/versions/1`, { token: admin });
    expect(after.status).toBe(200);
    expect(after.json.version_id).toBe(v1Id);
    expect(after.json.content_digest).toBe(v1Digest);
    expect(after.json.definition.content).toBe("Hello {{name}} v1");
  });

  it("rejects tampered content_digest on write and on read/download", async () => {
    const wrong = "sha256:" + "0".repeat(64);
    const rejected = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "bad digest",
        expected_latest_version: 2,
        content_digest: wrong,
        definition: { content: "should not persist", variables: [] },
      },
    });
    expect(rejected.status).toBe(422);
    expect(rejected.json.error.code).toBe("digest_mismatch");

    const detail = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: admin });
    expect(detail.status).toBe(200);
    expect(detail.json.latest_version).toBe(2);

    const tamper = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "r05-e2e-tamper",
        title: "Tamper Target",
        sharing_scope: "workspace",
        definition: { content: "tamper target", variables: [] },
      },
    });
    expect(tamper.status).toBe(201);
    const tamperId = tamper.json.id;
    const tamperDigest = tamper.json.content_digest;

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec("DROP TRIGGER version_immutable_update");
    raw.prepare("UPDATE ai_asset_versions SET content_digest=? WHERE asset_id=? AND version=1").run(wrong, tamperId);
    raw.close();

    const download = await call(server.base, "GET", `/v1/prompts/${tamperId}/download?version=1`, { token: admin });
    expect(download.status).toBe(409);
    expect(download.json.error.code).toBe("digest_mismatch");

    const read = await call(server.base, "GET", `/v1/prompts/${tamperId}/versions/1`, { token: admin });
    expect(read.status).toBe(409);
    expect(read.json.error.code).toBe("digest_mismatch");

    const restore = new DatabaseSync(dbPath);
    restore.exec("PRAGMA busy_timeout=5000;");
    restore
      .prepare("UPDATE ai_asset_versions SET content_digest=? WHERE asset_id=? AND version=1")
      .run(tamperDigest, tamperId);
    restore.exec(
      "CREATE TRIGGER version_immutable_update BEFORE UPDATE ON ai_asset_versions BEGIN SELECT RAISE(ABORT,'immutable_version'); END;",
    );
    restore.close();

    const restored = await call(server.base, "GET", `/v1/prompts/${tamperId}/download?version=1`, { token: admin });
    expect(restored.status).toBe(200);
  });

  it("downloads version content with verified digest headers", async () => {
    const dl = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: admin });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("x-content-digest")).toBe(v2Digest);
    expect(dl.headers.get("x-version-id")).toBe(v2Id);
    expect(dl.headers.get("x-stable-id")).toBe(stableId);
    expect(dl.headers.get("x-version")).toBe("2");
    expect("sha256:" + sha256Hex(dl.text)).toBe(v2Digest);
    expect(JSON.parse(dl.text).content).toBe("Hello {{name}} v2");

    const byAlias = await call(server.base, "GET", `/v1/prompts/${assetId}/download?alias=production`, { token: admin });
    expect(byAlias.status).toBe(200);
    expect(byAlias.headers.get("x-content-digest")).toBe(v1Digest);

    const missingRef = await call(server.base, "GET", `/v1/prompts/${assetId}/download`, { token: admin });
    expect(missingRef.status).toBe(422);
  });

  it("searches catalog by query", async () => {
    const found = await call(server.base, "GET", "/v1/prompts?q=r05-e2e", { token: admin });
    expect(found.status).toBe(200);
    expect(found.json.items.some((x: any) => x.id === assetId && x.stable_id === stableId)).toBe(true);
    const none = await call(server.base, "GET", "/v1/prompts?q=no-such-r05-asset", { token: admin });
    expect(none.status).toBe(200);
    expect(none.json.items).toHaveLength(0);
  });

  it("revokes a version with audited RBAC and blocks resolve/download", async () => {
    const editor = await mintToken("editor-r05", "editor@example.test");
    const member = await call(server.base, "POST", "/v1/admin/members", {
      token: admin,
      body: { access_subject: "editor-r05", email: "editor@example.test", role: "editor" },
    });
    expect(member.status).toBe(201);

    const forbidden = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: editor,
      body: { reason: "editor cannot revoke" },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.code).toBe("permission_denied");

    const noReason = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: admin,
      body: { reason: "   " },
    });
    expect(noReason.status).toBe(422);

    const revoked = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: admin,
      body: { reason: "incident r05 synthetic" },
    });
    expect(revoked.status).toBe(201);
    expect(revoked.json.revoked).toBe(true);
    expect(revoked.json.version_id).toBe(v1Id);
    expect(revoked.json.version).toBe(1);

    const again = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/1/revoke`, {
      token: admin,
      body: { reason: "duplicate revoke" },
    });
    expect(again.status).toBe(409);

    const dl = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=1`, { token: admin });
    expect(dl.status).toBe(410);
    expect(dl.json.error.code).toBe("version_revoked");

    const resolveRevoked = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: admin,
      body: { ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolveRevoked.status).toBe(410);
    expect(resolveRevoked.json.error.code).toBe("version_revoked");

    const stageRevoked = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/staging`, {
      token: admin,
      body: { version: 1, expected_revision: 0, reason: "should fail" },
    });
    expect(stageRevoked.status).toBe(422);
    expect(stageRevoked.json.error.code).toBe("version_revoked");

    const history = await call(server.base, "GET", `/v1/prompts/${assetId}/versions/1`, { token: admin });
    expect(history.status).toBe(200);
    expect(history.json.revoked).toBe(true);
    expect(history.json.content_digest).toBe(v1Digest);

    const audit = await call(server.base, "GET", "/v1/audit-logs", { token: admin });
    expect(audit.status).toBe(200);
    const evt = audit.json.items.find(
      (x: any) => x.event_type === "asset.version_revoked" && x.asset_id === assetId && x.version === 1,
    );
    expect(evt).toBeTruthy();
    expect(evt.reason).toBe("incident r05 synthetic");

    const publishV2 = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 1, reason: "promote v2 after revoke" },
    });
    expect(publishV2.status).toBe(200);
    expect(publishV2.json.version).toBe(2);

    const resolved = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: admin,
      body: { ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.resolved_version).toBe(2);
    expect(resolved.json.version_id).toBe(v2Id);
    expect(resolved.json.content_digest).toBe(v2Digest);
    expect(resolved.json.rendered_content).toBe("Hello Ana v2");
  });

  it("reconciles the is_latest projection after drift", async () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.prepare("UPDATE ai_asset_latest SET version_id=?, version=1 WHERE asset_id=?").run(v1Id, assetId);
    raw.close();

    const drifted = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    expect(drifted.json.items.find((x: any) => x.version === 1).is_latest).toBe(true);
    expect(drifted.json.items.find((x: any) => x.version === 2).is_latest).toBe(false);

    const reconciled = await call(server.base, "POST", "/v1/admin/reconcile-latest", { token: admin });
    expect(reconciled.status).toBe(200);
    expect(reconciled.json.repaired).toBeGreaterThanOrEqual(1);

    const fixed = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    expect(fixed.json.items.find((x: any) => x.version === 1).is_latest).toBe(false);
    expect(fixed.json.items.find((x: any) => x.version === 2).is_latest).toBe(true);
  });

  it("replays identical Idempotency-Key and rejects divergent payload", async () => {
    const body = {
      name: "r05-e2e-idem",
      title: "Idempotent Asset",
      sharing_scope: "workspace",
      definition: { content: "idem {{x}}", variables: [{ name: "x", type: "string", required: true }] },
    };
    const first = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "r05-idem-1" },
      body,
    });
    expect(first.status).toBe(201);
    const replay = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "r05-idem-1" },
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(first.json.id);

    const divergent = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "r05-idem-1" },
      body: { ...body, title: "Different Payload" },
    });
    expect(divergent.status).toBe(409);
    expect(divergent.json.error.code).toBe("idempotency_conflict");

    const search = await call(server.base, "GET", "/v1/prompts?q=r05-e2e-idem", { token: admin });
    expect(search.json.items.filter((x: any) => x.name === "r05-e2e-idem")).toHaveLength(1);
  });

  it("stores and hydrates skill assets through the filesystem bucket", async () => {
    const skill = await call(server.base, "POST", "/v1/skills", {
      token: admin,
      body: {
        name: "r05-e2e-skill",
        title: "R05 Skill",
        sharing_scope: "workspace",
        definition: {
          description: "Synthetic skill for R05 E2E",
          body: "Follow the guide.",
          allowed_tools: [],
          assets: { "guide.md": { text_content: "# R05 guide" } },
        },
      },
    });
    expect(skill.status).toBe(201);
    expect(skill.json.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const resolved = await call(server.base, "POST", `/v1/skills/${skill.json.id}/resolve`, {
      token: admin,
      body: { ref: { version: 1 } },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.definition.assets["guide.md"].text_content).toBe("# R05 guide");
    const dl = await call(server.base, "GET", `/v1/skills/${skill.json.id}/download?version=1`, { token: admin });
    expect(dl.status).toBe(200);
    expect("sha256:" + sha256Hex(dl.text)).toBe(skill.json.content_digest);
  });

  it("hides assets from another tenant workspace (404, no leakage)", async () => {
    const outsider = await mintToken("outsider-r05", "outsider@example.test");
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec(
      "INSERT INTO organizations(id,name) VALUES('org-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-out','org-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-out','outsider-r05','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-out','user-out','admin');",
    );
    raw.close();

    const me = await call(server.base, "GET", "/v1/me", { token: outsider });
    expect(me.status).toBe(200);
    expect(me.json.principal.workspace_id).toBe("ws-out");

    const read = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: outsider });
    expect(read.status).toBe(404);
    expect(read.json.error.code).toBe("asset_not_found");

    const download = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: outsider });
    expect(download.status).toBe(404);

    const resolve = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: outsider,
      body: { ref: { version: 2 } },
    });
    expect(resolve.status).toBe(404);

    const revoke = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/2/revoke`, {
      token: outsider,
      body: { reason: "cross tenant attempt" },
    });
    expect(revoke.status).toBe(404);

    const search = await call(server.base, "GET", "/v1/prompts?q=r05-e2e", { token: outsider });
    expect(search.status).toBe(200);
    expect(search.json.items).toHaveLength(0);

    const audit = await call(server.base, "GET", "/v1/audit-logs", { token: outsider });
    expect(audit.status).toBe(200);
    expect(audit.json.items.some((x: any) => x.asset_id === assetId)).toBe(false);

    const stillThere = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    expect(stillThere.json.items.find((x: any) => x.version === 2).revoked).toBe(false);
  });

  it("restarts the process and preserves versions, revocation, audit and digests", async () => {
    await server.stop();
    server = await startServer(env);

    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);

    const detail = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: admin });
    expect(detail.status).toBe(200);
    expect(detail.json.latest_version).toBe(2);
    expect(detail.json.stable_id).toBe(stableId);

    const versions = await call(server.base, "GET", `/v1/prompts/${assetId}/versions`, { token: admin });
    expect(versions.status).toBe(200);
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
    expect(dl.headers.get("x-content-digest")).toBe(v2Digest);
    expect("sha256:" + sha256Hex(dl.text)).toBe(v2Digest);

    const revokedDl = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=1`, { token: admin });
    expect(revokedDl.status).toBe(410);

    const audit = await call(server.base, "GET", "/v1/audit-logs", { token: admin });
    expect(
      audit.json.items.some(
        (x: any) => x.event_type === "asset.version_revoked" && x.asset_id === assetId && x.version === 1,
      ),
    ).toBe(true);

    const search = await call(server.base, "GET", "/v1/prompts?q=r05-e2e", { token: admin });
    expect(search.json.items.some((x: any) => x.id === assetId)).toBe(true);
  }, 40000);
});
