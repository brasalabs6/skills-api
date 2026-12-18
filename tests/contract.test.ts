import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const jwtSecret = "chg003-local-test-secret-not-for-production-32b";
const adminEmail = "admin@example.test";
const adminSub = "chg003-admin";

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

describe("CHG-003 versioned catalog contract (real HTTP + real SQLite + real process)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-chg003-"));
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
  let editor: string;
  let outsider: string;
  let promptId = "";
  let promptStableId = "";
  let v1Digest = "";
  let v1VersionId = "";
  let v2Digest = "";
  let v2VersionId = "";
  let skillId = "";
  let skillDigest = "";

  beforeAll(async () => {
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
    editor = await mintToken("chg003-editor", "editor@example.test");
    outsider = await mintToken("chg003-outsider", "outsider@example.test");
    const member = await call(server.base, "POST", "/v1/admin/members", {
      token: admin,
      body: { access_subject: "chg003-editor", email: "editor@example.test", role: "editor" },
    });
    expect(member.status).toBe(201);
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec(
      "INSERT INTO organizations(id,name) VALUES('org-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-out','org-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-out','chg003-outsider','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-out','user-out','admin');",
    );
    raw.close();
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("publishes v1/v2 with stable_id, version_id, content_digest, is_latest and revoked", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "contract-prompt",
        title: "Contract Prompt",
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
    expect(created.json.deduplicated).toBe(false);
    promptId = created.json.id;
    promptStableId = created.json.stable_id;
    v1Digest = created.json.content_digest;
    v1VersionId = created.json.version_id;

    const v2 = await call(server.base, "POST", `/v1/prompts/${promptId}/versions`, {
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
    expect(v2.json.stable_id).toBe(promptStableId);
    expect(v2.json.version_id).not.toBe(v1VersionId);
    expect(v2.json.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(v2.json.is_latest).toBe(true);
    v2Digest = v2.json.content_digest;
    v2VersionId = v2.json.version_id;

    const versions = await call(server.base, "GET", `/v1/prompts/${promptId}/versions`, { token: admin });
    expect(versions.status).toBe(200);
    expect(versions.json.items).toHaveLength(2);
    const one = versions.json.items.find((x: any) => x.version === 1);
    const two = versions.json.items.find((x: any) => x.version === 2);
    expect(one).toMatchObject({
      stable_id: promptStableId,
      version_id: v1VersionId,
      content_digest: v1Digest,
      is_latest: false,
      revoked: false,
    });
    expect(two).toMatchObject({
      stable_id: promptStableId,
      version_id: v2VersionId,
      content_digest: v2Digest,
      is_latest: true,
      revoked: false,
    });
  });

  it("exports a version by version, version_id and alias with verified digest", async () => {
    const byVersion = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=1`, { token: admin });
    expect(byVersion.status).toBe(200);
    expect(byVersion.json).toMatchObject({
      stable_id: promptStableId,
      type: "prompt",
      name: "contract-prompt",
      version: 1,
      version_id: v1VersionId,
      content_digest: v1Digest,
    });
    expect(byVersion.json.files).toEqual([]);
    expect(byVersion.json.definition.content).toBe("Hello {{name}} v1");

    const byVersionId = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version_id=${v2VersionId}`, {
      token: admin,
    });
    expect(byVersionId.status).toBe(200);
    expect(byVersionId.json.version).toBe(2);
    expect(byVersionId.json.content_digest).toBe(v2Digest);

    const published = await call(server.base, "POST", `/v1/prompts/${promptId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "publish v2 for export" },
    });
    expect(published.status).toBe(200);
    const byAlias = await call(server.base, "GET", `/v1/prompts/${promptId}/export?alias=production`, { token: admin });
    expect(byAlias.status).toBe(200);
    expect(byAlias.json.version).toBe(2);
    expect(byAlias.json.content_digest).toBe(v2Digest);

    const none = await call(server.base, "GET", `/v1/prompts/${promptId}/export`, { token: admin });
    expect(none.status).toBe(422);
    expect(none.json.error.code).toBe("validation_error");

    const both = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=1&alias=production`, {
      token: admin,
    });
    expect(both.status).toBe(422);
  });

  it("imports into another workspace idempotently and deduplicates replays", async () => {
    const exported = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=2`, { token: admin });
    expect(exported.status).toBe(200);
    const payload = exported.json;

    const first = await call(server.base, "POST", "/v1/prompts/import", { token: outsider, body: payload });
    expect(first.status).toBe(201);
    expect(first.json.deduplicated).toBe(false);
    expect(first.json.version).toBe(1);
    expect(first.json.content_digest).toBe(v2Digest);
    expect(first.json.definition_hash).toBe(v2Digest.slice("sha256:".length));
    expect(first.json.stable_id).not.toBe(promptStableId);
    const importedId = first.json.stable_id;

    const replay = await call(server.base, "POST", "/v1/prompts/import", { token: outsider, body: payload });
    expect(replay.status).toBe(200);
    expect(replay.json.deduplicated).toBe(true);
    expect(replay.json.version).toBe(1);
    expect(replay.json.version_id).toBe(first.json.version_id);
    expect(replay.json.stable_id).toBe(importedId);

    const versions = await call(server.base, "GET", `/v1/prompts/${importedId}/versions`, { token: outsider });
    expect(versions.status).toBe(200);
    expect(versions.json.items).toHaveLength(1);

    const divergent = await call(server.base, "POST", "/v1/prompts/import", {
      token: outsider,
      body: { ...payload, content_digest: "sha256:" + "0".repeat(64) },
    });
    expect(divergent.status).toBe(422);
    expect(divergent.json.error.code).toBe("digest_mismatch");

    const detail = await call(server.base, "GET", `/v1/prompts/${importedId}`, { token: outsider });
    expect(detail.status).toBe(200);
    expect(detail.json.latest_version).toBe(1);
  });

  it("imports a new version into an existing asset with CAS and dedupes identical content", async () => {
    const exportedV1 = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=1`, { token: admin });
    expect(exportedV1.status).toBe(200);
    const payload = exportedV1.json;

    const existing = await call(server.base, "POST", "/v1/prompts/import", { token: admin, body: payload });
    expect(existing.status).toBe(200);
    expect(existing.json.deduplicated).toBe(true);
    expect(existing.json.version).toBe(1);
    expect(existing.json.version_id).toBe(v1VersionId);
    expect(existing.json.content_digest).toBe(v1Digest);
    expect(existing.json.stable_id).toBe(promptStableId);

    const newDefinition = {
      content: "Hello {{name}} v3",
      variables: [{ name: "name", type: "string", required: true }],
    };
    const created = await call(server.base, "POST", "/v1/prompts/import", {
      token: admin,
      body: {
        ...payload,
        definition: newDefinition,
        content_digest: undefined,
        definition_hash: undefined,
        expected_latest_version: 2,
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.deduplicated).toBe(false);
    expect(created.json.version).toBe(3);
    expect(created.json.stable_id).toBe(promptStableId);
    expect(created.json.is_latest).toBe(true);
    const v3Digest = created.json.content_digest;
    const v3VersionId = created.json.version_id;

    const replay = await call(server.base, "POST", "/v1/prompts/import", {
      token: admin,
      body: {
        ...payload,
        definition: newDefinition,
        content_digest: v3Digest,
        definition_hash: v3Digest.slice("sha256:".length),
        expected_latest_version: 3,
      },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.deduplicated).toBe(true);
    expect(replay.json.version).toBe(3);
    expect(replay.json.version_id).toBe(v3VersionId);

    const stale = await call(server.base, "POST", "/v1/prompts/import", {
      token: admin,
      body: {
        ...payload,
        definition: { content: "Hello {{name}} v4", variables: [{ name: "name", type: "string", required: true }] },
        content_digest: undefined,
        definition_hash: undefined,
        expected_latest_version: 1,
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("version_conflict");
  });

  it("exports and imports a skill with hydrated files and verifies skill_files", async () => {
    const created = await call(server.base, "POST", "/v1/skills", {
      token: admin,
      body: {
        name: "contract-skill",
        title: "Contract Skill",
        sharing_scope: "workspace",
        definition: {
          description: "Synthetic skill for CHG-003",
          body: "Follow the guide.",
          allowed_tools: [],
          assets: { "guide.md": { text_content: "# CHG-003 guide" } },
        },
      },
    });
    expect(created.status).toBe(201);
    skillId = created.json.id;
    skillDigest = created.json.content_digest;
    expect(skillDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const exported = await call(server.base, "GET", `/v1/skills/${skillId}/export?version=1`, { token: admin });
    expect(exported.status).toBe(200);
    expect(exported.json.type).toBe("skill");
    expect(exported.json.content_digest).toBe(skillDigest);
    expect(exported.json.definition.assets["guide.md"].text_content).toBe("# CHG-003 guide");
    expect(exported.json.files).toHaveLength(1);
    expect(exported.json.files[0].filename).toBe("guide.md");
    expect(exported.json.files[0].sha256).toBe(sha256Hex("# CHG-003 guide"));

    const imported = await call(server.base, "POST", "/v1/skills/import", { token: outsider, body: exported.json });
    expect(imported.status).toBe(201);
    expect(imported.json.content_digest).toBe(skillDigest);
    const replay = await call(server.base, "POST", "/v1/skills/import", { token: outsider, body: exported.json });
    expect(replay.status).toBe(200);
    expect(replay.json.deduplicated).toBe(true);

    const resolved = await call(server.base, "POST", `/v1/skills/${imported.json.stable_id}/resolve`, {
      token: outsider,
      body: { ref: { version: 1 } },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.definition.assets["guide.md"].text_content).toBe("# CHG-003 guide");

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.prepare("UPDATE skill_files SET sha256=? WHERE asset_id=? AND version=1 AND filename='guide.md'").run(
      "f".repeat(64),
      skillId,
    );
    raw.close();

    const tamperedResolve = await call(server.base, "POST", `/v1/skills/${skillId}/resolve`, {
      token: admin,
      body: { ref: { version: 1 } },
    });
    expect(tamperedResolve.status).toBe(409);
    expect(tamperedResolve.json.error.code).toBe("digest_mismatch");

    const tamperedDownload = await call(server.base, "GET", `/v1/skills/${skillId}/download?version=1`, { token: admin });
    expect(tamperedDownload.status).toBe(409);
    expect(tamperedDownload.json.error.code).toBe("digest_mismatch");

    const tamperedExport = await call(server.base, "GET", `/v1/skills/${skillId}/export?version=1`, { token: admin });
    expect(tamperedExport.status).toBe(409);
    expect(tamperedExport.json.error.code).toBe("digest_mismatch");

    const restore = new DatabaseSync(dbPath);
    restore.exec("PRAGMA busy_timeout=5000;");
    restore
      .prepare("UPDATE skill_files SET sha256=? WHERE asset_id=? AND version=1 AND filename='guide.md'")
      .run(sha256Hex("# CHG-003 guide"), skillId);
    restore.close();

    const restored = await call(server.base, "GET", `/v1/skills/${skillId}/download?version=1`, { token: admin });
    expect(restored.status).toBe(200);
    expect(restored.headers.get("x-content-digest")).toBe(skillDigest);
  });

  it("blocks export/download of a revoked version with 410 and keeps history", async () => {
    const revoked = await call(server.base, "POST", `/v1/prompts/${promptId}/versions/1/revoke`, {
      token: admin,
      body: { reason: "chg-003 synthetic revoke" },
    });
    expect(revoked.status).toBe(201);
    expect(revoked.json.revoked).toBe(true);
    expect(revoked.json.version_id).toBe(v1VersionId);

    const exportRevoked = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=1`, { token: admin });
    expect(exportRevoked.status).toBe(410);
    expect(exportRevoked.json.error.code).toBe("version_revoked");

    const downloadRevoked = await call(server.base, "GET", `/v1/prompts/${promptId}/download?version=1`, { token: admin });
    expect(downloadRevoked.status).toBe(410);
    expect(downloadRevoked.json.error.code).toBe("version_revoked");

    const history = await call(server.base, "GET", `/v1/prompts/${promptId}/versions/1`, { token: admin });
    expect(history.status).toBe(200);
    expect(history.json.revoked).toBe(true);
    expect(history.json.content_digest).toBe(v1Digest);
  });

  it("lists with deterministic order updated_at DESC, id ASC and validates limit 1..100", async () => {
    for (const name of ["pagination-a", "pagination-b", "pagination-c"]) {
      const created = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name,
          title: `Pagination ${name}`,
          sharing_scope: "workspace",
          definition: { content: `content ${name}`, variables: [] },
        },
      });
      expect(created.status).toBe(201);
    }
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec("UPDATE ai_assets SET updated_at='2026-01-01T00:00:00Z' WHERE name LIKE 'pagination-%'");
    raw.close();

    const first = await call(server.base, "GET", "/v1/prompts?q=pagination-&limit=2", { token: admin });
    expect(first.status).toBe(200);
    expect(first.json.items).toHaveLength(2);
    const second = await call(server.base, "GET", "/v1/prompts?q=pagination-&limit=2", { token: admin });
    expect(second.json.items.map((x: any) => x.id)).toEqual(first.json.items.map((x: any) => x.id));
    expect(first.json.items[0].id < first.json.items[1].id).toBe(true);

    for (const bad of ["0", "101", "-1", "abc", "1.5"]) {
      const res = await call(server.base, "GET", `/v1/prompts?limit=${bad}`, { token: admin });
      expect(res.status).toBe(422);
      expect(res.json.error.code).toBe("validation_error");
    }
  });

  it("enforces real service-token scopes: asset:resolve and execution:report", async () => {
    const legacy = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "legacy-scope", scopes: ["resolve"] },
    });
    expect(legacy.status).toBe(422);
    expect(legacy.json.error.code).toBe("validation_error");

    const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "resolver", scopes: ["asset:resolve"] },
    });
    expect(resolver.status).toBe(201);
    expect(resolver.json.token.startsWith("reg_")).toBe(true);

    const reporter = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "reporter", scopes: ["execution:report"] },
    });
    expect(reporter.status).toBe(201);

    const resolved = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolver.json.token,
      body: { ref: { version: 2 }, variables: { name: "Ana" }, caller_app: "contract-test" },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.resolved_version).toBe(2);
    expect(resolved.json.content_digest).toBe(v2Digest);
    expect(resolved.json.version_id).toBe(v2VersionId);
    expect(resolved.json.rendered_content).toBe("Hello Ana v2");
    const traceId = resolved.json.trace_id;

    const exportedByToken = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=2`, {
      token: resolver.json.token,
    });
    expect(exportedByToken.status).toBe(200);
    expect(exportedByToken.json.content_digest).toBe(v2Digest);

    const resolverReport = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: resolver.json.token,
      body: { status: "success" },
    });
    expect(resolverReport.status).toBe(403);
    expect(resolverReport.json.error.code).toBe("permission_denied");

    const reported = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: reporter.json.token,
      body: { status: "success", model: "synthetic-model", latency_ms: 12 },
    });
    expect(reported.status).toBe(200);
    expect(reported.json.ok).toBe(true);

    const again = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: reporter.json.token,
      body: { status: "failure" },
    });
    expect(again.status).toBe(404);
    expect(again.json.error.code).toBe("execution_not_found");

    const executions = await call(server.base, "GET", "/v1/executions", { token: admin });
    expect(executions.status).toBe(200);
    const trace = executions.json.items.find((x: any) => x.trace_id === traceId);
    expect(trace.status).toBe("success");

    const revokedToken = await call(server.base, "DELETE", `/v1/admin/service-tokens/${resolver.json.id}`, {
      token: admin,
    });
    expect(revokedToken.status).toBe(204);
    const afterRevoke = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolver.json.token,
      body: { ref: { version: 2 }, variables: { name: "Ana" } },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("restricts import to editor/publisher/admin and hides cross-tenant assets", async () => {
    const exported = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=2`, { token: admin });
    expect(exported.status).toBe(200);

    const viewer = await mintToken("chg003-viewer", "viewer@example.test");
    const member = await call(server.base, "POST", "/v1/admin/members", {
      token: admin,
      body: { access_subject: "chg003-viewer", email: "viewer@example.test", role: "viewer" },
    });
    expect(member.status).toBe(201);
    const viewerImport = await call(server.base, "POST", "/v1/prompts/import", { token: viewer, body: exported.json });
    expect(viewerImport.status).toBe(403);
    expect(viewerImport.json.error.code).toBe("permission_denied");

    const editorImport = await call(server.base, "POST", "/v1/prompts/import", {
      token: editor,
      body: { ...exported.json, name: "editor-imported-prompt" },
    });
    expect(editorImport.status).toBe(201);

    const crossExport = await call(server.base, "GET", `/v1/prompts/${promptId}/export?version=2`, { token: outsider });
    expect(crossExport.status).toBe(404);
    expect(crossExport.json.error.code).toBe("asset_not_found");

    const crossImport = await call(server.base, "POST", "/v1/prompts/import", {
      token: outsider,
      body: { ...exported.json, name: "outsider-prompt" },
    });
    expect(crossImport.status).toBe(201);
    const outsiderList = await call(server.base, "GET", "/v1/prompts?q=outsider-prompt", { token: outsider });
    expect(outsiderList.json.items).toHaveLength(1);
    const adminList = await call(server.base, "GET", "/v1/prompts?q=outsider-prompt", { token: admin });
    expect(adminList.json.items).toHaveLength(0);
  });
});
