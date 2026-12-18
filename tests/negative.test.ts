import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const jwtSecret = "negative-local-test-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const adminSub = "negative-admin";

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

async function mintToken(
  sub: string,
  email: string,
  opts: { secret?: string; issuer?: string; audience?: string } = {},
): Promise<string> {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer(opts.issuer ?? "skills-api-selfhosted")
    .setAudience(opts.audience ?? "skills-api")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(opts.secret ?? jwtSecret));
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

describe("CHG-001 negative and adversarial scenarios (real HTTP + real SQLite)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-negative-"));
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
  let v1Digest = "";
  let v2Digest = "";

  beforeAll(async () => {
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects requests without credentials with 401 authentication_required", async () => {
    for (const path of ["/v1/me", "/v1/prompts", "/v1/audit-logs"]) {
      const res = await call(server.base, "GET", path);
      expect(res.status).toBe(401);
      expect(res.json.error.code).toBe("authentication_required");
    }
  });

  it("rejects invalid JWT, wrong signature, wrong issuer and wrong audience with 401", async () => {
    const invalid = await call(server.base, "GET", "/v1/me", { token: "not-a-jwt" });
    expect(invalid.status).toBe(401);
    expect(invalid.json.error.code).toBe("authentication_required");

    const wrongSignature = await mintToken(adminSub, adminEmail, {
      secret: "another-secret-that-is-not-the-configured-one-32b",
    });
    const badSig = await call(server.base, "GET", "/v1/me", { token: wrongSignature });
    expect(badSig.status).toBe(401);
    expect(badSig.json.error.code).toBe("authentication_required");

    const wrongIssuer = await mintToken(adminSub, adminEmail, { issuer: "other-issuer" });
    const badIss = await call(server.base, "GET", "/v1/me", { token: wrongIssuer });
    expect(badIss.status).toBe(401);

    const wrongAudience = await mintToken(adminSub, adminEmail, { audience: "other-audience" });
    const badAud = await call(server.base, "GET", "/v1/me", { token: wrongAudience });
    expect(badAud.status).toBe(401);

    const valid = await call(server.base, "GET", "/v1/me", { token: admin });
    expect(valid.status).toBe(200);
    expect(valid.json.principal.role).toBe("admin");
  });

  it("prepares a published asset with two versions for the adversarial cases", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "negative-prompt",
        title: "Negative Prompt",
        sharing_scope: "workspace",
        definition: { content: "negative v1 {{name}}", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);
    assetId = created.json.id;
    v1Digest = created.json.content_digest;

    const v2 = await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: {
        notes: "v2",
        expected_latest_version: 1,
        definition: { content: "negative v2 {{name}}", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(v2.status).toBe(201);
    v2Digest = v2.json.content_digest;

    const published = await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "negative suite publish" },
    });
    expect(published.status).toBe(200);
  });

  it("hides assets from another tenant workspace on read, download and resolve (404)", async () => {
    const outsider = await mintToken("negative-outsider", "outsider@example.test");
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec(
      "INSERT INTO organizations(id,name) VALUES('org-neg','Neg'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-neg','org-neg','Neg'); INSERT INTO users(id,access_subject,email) VALUES('user-neg','negative-outsider','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-neg','user-neg','admin');",
    );
    raw.close();

    const me = await call(server.base, "GET", "/v1/me", { token: outsider });
    expect(me.status).toBe(200);
    expect(me.json.principal.workspace_id).toBe("ws-neg");

    const read = await call(server.base, "GET", `/v1/prompts/${assetId}`, { token: outsider });
    expect(read.status).toBe(404);
    expect(read.json.error.code).toBe("asset_not_found");

    const download = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: outsider });
    expect(download.status).toBe(404);
    expect(download.json.error.code).toBe("asset_not_found");

    const resolve = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: outsider,
      body: { ref: { version: 2 } },
    });
    expect(resolve.status).toBe(404);
    expect(resolve.json.error.code).toBe("asset_not_found");

    const stillThere = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: admin });
    expect(stillThere.status).toBe(200);
  });

  it("rejects a tampered content_digest with 409 digest_mismatch on download and read", async () => {
    const tamper = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "negative-tamper",
        title: "Tamper Target",
        sharing_scope: "workspace",
        definition: { content: "tamper target", variables: [] },
      },
    });
    expect(tamper.status).toBe(201);
    const tamperId = tamper.json.id;
    const originalDigest = tamper.json.content_digest;
    const wrong = "sha256:" + "0".repeat(64);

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
    restore.prepare("UPDATE ai_asset_versions SET content_digest=? WHERE asset_id=? AND version=1").run(originalDigest, tamperId);
    restore.exec(
      "CREATE TRIGGER version_immutable_update BEFORE UPDATE ON ai_asset_versions BEGIN SELECT RAISE(ABORT,'immutable_version'); END;",
    );
    restore.close();

    const restored = await call(server.base, "GET", `/v1/prompts/${tamperId}/download?version=1`, { token: admin });
    expect(restored.status).toBe(200);
  });

  it("returns 410 version_revoked on download and resolve after revocation", async () => {
    const revoke = await call(server.base, "POST", `/v1/prompts/${assetId}/versions/2/revoke`, {
      token: admin,
      body: { reason: "negative suite revoke" },
    });
    expect(revoke.status).toBe(201);
    expect(revoke.json.revoked).toBe(true);

    const download = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=2`, { token: admin });
    expect(download.status).toBe(410);
    expect(download.json.error.code).toBe("version_revoked");

    const resolve = await call(server.base, "POST", `/v1/prompts/${assetId}/resolve`, {
      token: admin,
      body: { ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolve.status).toBe(410);
    expect(resolve.json.error.code).toBe("version_revoked");

    const v1Download = await call(server.base, "GET", `/v1/prompts/${assetId}/download?version=1`, { token: admin });
    expect(v1Download.status).toBe(200);
    expect(v1Download.headers.get("x-content-digest")).toBe(v1Digest);
  });

  it("rejects a divergent idempotent replay with 409 idempotency_conflict", async () => {
    const body = {
      name: "negative-idem",
      title: "Idempotent Negative",
      sharing_scope: "workspace",
      definition: { content: "idem {{x}}", variables: [{ name: "x", type: "string", required: true }] },
    };
    const first = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "negative-idem-1" },
      body,
    });
    expect(first.status).toBe(201);

    const replay = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "negative-idem-1" },
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(first.json.id);

    const divergent = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      headers: { "idempotency-key": "negative-idem-1" },
      body: { ...body, title: "Divergent Payload" },
    });
    expect(divergent.status).toBe(409);
    expect(divergent.json.error.code).toBe("idempotency_conflict");
    expect(v2Digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
