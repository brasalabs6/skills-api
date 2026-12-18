import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";
import pg from "pg";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const jwtSecret = "chg005-local-test-secret-not-for-production-32b";
const adminEmail = "admin@example.test";
const adminSub = "chg005-admin";
const webhookKey = Buffer.alloc(32, 11).toString("base64");
const pgAdminUrl = process.env.HUB_PG_ADMIN_URL ?? process.env.DATABASE_URL ?? "";

type ServerHandle = {
  proc: ChildProcessWithoutNullStreams;
  port: number;
  base: string;
  stop: () => Promise<void>;
};

function ensureBuild(): void {
  if (existsSync(join(repoRoot, "dist/client/index.html")) && existsSync(join(repoRoot, "dist/skills_api/wrangler.json"))) return;
  const build = spawnSync("npm", ["run", "build"], { cwd: repoRoot, encoding: "utf8", timeout: 300000 });
  if (build.status !== 0) throw new Error("npm run build failed: " + String(build.stderr || build.stdout).slice(-1500));
}

async function startServer(env: Record<string, string>): Promise<ServerHandle> {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  if (!("SKILLS_UI_DIR" in env)) delete childEnv.SKILLS_UI_DIR;
  const proc = spawn(process.execPath, ["apps/selfhosted/main.ts"], {
    cwd: repoRoot,
    env: childEnv,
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

function baseEnv(tmpDir: string, extra: Record<string, string> = {}): Record<string, string> {
  mkdirSync(tmpDir, { recursive: true });
  return {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_DB_PATH: join(tmpDir, "skills.sqlite"),
    SKILLS_ASSETS_DIR: join(tmpDir, "assets"),
    SELFHOSTED_JWT_SECRET: jwtSecret,
    SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
    SELFHOSTED_JWT_AUDIENCE: "skills-api",
    BOOTSTRAP_ADMIN_EMAIL: adminEmail,
    APP_ENV: "test",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    LOCAL_DEV_KEY: "",
    ...extra,
  };
}

async function startReceiver(tmpDir: string, certDir: string, logName: string): Promise<{ port: number; kill: () => void }> {
  const receiver = spawn(process.execPath, [resolve(repoRoot, "tests/acceptance/CHG-004/helpers/webhook-receiver.mjs")], {
    env: {
      ...process.env,
      RECEIVER_CERT: join(certDir, "cert.pem"),
      RECEIVER_KEY: join(certDir, "key.pem"),
      RECEIVER_MODE: "ok",
      RECEIVER_LOG: join(tmpDir, logName),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise<number>((resolvePort, reject) => {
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
  return { port, kill: () => receiver.kill("SIGTERM") };
}

describe("CHG-005 self-hosted boot: UI + API on one host, profile-aware readyz, Hub surface", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-chg005-boot-"));
  const dbPath = join(tmpDir, "skills.sqlite");
  const certDir = join(tmpDir, "tls");
  const env = baseEnv(tmpDir, {
    WEBHOOK_ENCRYPTION_KEY: webhookKey,
    SELFHOSTED_SWEEP_INTERVAL_MS: "150",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
  });

  let server: ServerHandle;
  let admin: string;
  let stableId = "";
  let v1Digest = "";
  let v1VersionId = "";
  let v2Digest = "";
  let v2VersionId = "";
  let gatewayToken = "";

  beforeAll(async () => {
    ensureBuild();
    mkdirSync(certDir, { recursive: true });
    const gen = spawnSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", join(certDir, "key.pem"),
        "-out", join(certDir, "cert.pem"),
        "-days", "1", "-subj", "/CN=127.0.0.1",
        "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { encoding: "utf8" },
    );
    if (gen.status !== 0) throw new Error("openssl failed: " + gen.stderr);
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves the built React UI and the API on the same hostname/port", async () => {
    const index = await call(server.base, "GET", "/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.text).toContain('<div id="root">');

    const assetDir = join(repoRoot, "dist/client/assets");
    const jsFile = readFileSync(join(repoRoot, "dist/client/index.html"), "utf8").match(/assets\/[^"]+\.js/)?.[0];
    expect(jsFile).toBeTruthy();
    const js = await call(server.base, "GET", "/" + jsFile);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(js.text.length).toBeGreaterThan(100);
    expect(existsSync(join(assetDir, jsFile!.replace("assets/", "")))).toBe(true);

    const cssFile = readFileSync(join(repoRoot, "dist/client/index.html"), "utf8").match(/assets\/[^"]+\.css/)?.[0];
    expect(cssFile).toBeTruthy();
    const css = await call(server.base, "GET", "/" + cssFile);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    const spa = await call(server.base, "GET", "/prompts");
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-type")).toContain("text/html");
    expect(spa.text).toContain('<div id="root">');

    const api = await call(server.base, "GET", "/v1/me");
    expect(api.status).toBe(401);
    expect(api.json.error.code).toBe("authentication_required");

    const health = await call(server.base, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(health.json.status).toBe("ok");

    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.status).toBe("ready");
    expect(ready.json.profile).toBe("selfhosted");
    expect(ready.json.checks.database).toBe("ok");
    expect(ready.json.checks.storage).toBe("ok");
    expect(ready.json.checks.ui).toBe("ok");
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);
  });

  it("returns explicit 503 ui_not_built without breaking the API when the UI is absent", { timeout: 20000 }, async () => {
    const emptyUi = join(tmpDir, "empty-ui");
    mkdirSync(emptyUi, { recursive: true });
    const noUi = await startServer(baseEnv(join(tmpDir, "noui"), { SKILLS_UI_DIR: emptyUi }));
    try {
      const root = await call(noUi.base, "GET", "/");
      expect(root.status).toBe(503);
      expect(root.json.error.code).toBe("ui_not_built");
      const health = await call(noUi.base, "GET", "/healthz");
      expect(health.status).toBe(200);
      const api = await call(noUi.base, "GET", "/v1/me");
      expect(api.status).toBe(401);
      const ready = await call(noUi.base, "GET", "/readyz");
      expect(ready.status).toBe(503);
      expect(ready.json.status).toBe("not_ready");
      expect(ready.json.checks.ui).toBe("missing");
    } finally {
      await noUi.stop();
    }
  });

  it("runs the Hub journey: publish, promote, catalog, resolve by alias, download by version_id, revoke 410", async () => {
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "chg005-hub-prompt",
        title: "CHG-005 Hub Prompt",
        description: "synthetic fixture",
        sharing_scope: "workspace",
        notes: "v1",
        definition: { content: "Hello {{name}} v1", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);
    stableId = created.json.stable_id;
    v1Digest = created.json.content_digest;
    v1VersionId = created.json.version_id;

    const v2 = await call(server.base, "POST", `/v1/prompts/${stableId}/versions`, {
      token: admin,
      body: {
        expected_latest_version: 1,
        notes: "v2",
        definition: { content: "Hello {{name}} v2", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    expect(v2.status).toBe(201);
    expect(v2.json.version).toBe(2);
    v2Digest = v2.json.content_digest;
    v2VersionId = v2.json.version_id;

    const published = await call(server.base, "POST", `/v1/prompts/${stableId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "chg-005 hub publish" },
    });
    expect(published.status).toBe(200);
    expect(published.json.version).toBe(2);

    const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "chg005-gateway", scopes: ["asset:resolve"] },
    });
    expect(resolver.status).toBe(201);
    gatewayToken = resolver.json.token;
    expect(gatewayToken.startsWith("reg_")).toBe(true);

    const catalog = await call(server.base, "GET", "/v1/hub/catalog?kind=prompt", { token: gatewayToken });
    expect(catalog.status).toBe(200);
    const item = catalog.json.items.find((x: any) => x.stable_id === stableId);
    expect(item).toBeTruthy();
    expect(item.name).toBe("chg005-hub-prompt");
    expect(item.type).toBe("prompt");
    expect(item.latest_version).toBe(2);
    expect(item.latest_version_id).toBe(v2VersionId);
    expect(item.latest_content_digest).toBe(v2Digest);
    expect(item.aliases.production.version).toBe(2);
    expect(item.aliases.production.content_digest).toBe(v2Digest);
    expect(item.revoked_versions).toEqual([]);

    const resolved = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gatewayToken,
      body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" }, caller_app: "mcp-registry" },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.stable_id).toBe(stableId);
    expect(resolved.json.version).toBe(2);
    expect(resolved.json.version_id).toBe(v2VersionId);
    expect(resolved.json.content_digest).toBe(v2Digest);
    expect(resolved.json.definition_hash).toBe(v2Digest.slice("sha256:".length));
    expect(resolved.json.rendered_content).toBe("Hello Ana v2");
    expect(resolved.json.trace_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolved.json.definition.content).toBe("Hello {{name}} v2");
    expect(resolved.headers.get("x-content-digest")).toBe(v2Digest);
    expect(resolved.headers.get("x-version-id")).toBe(v2VersionId);
    expect(resolved.headers.get("x-stable-id")).toBe(stableId);
    expect(resolved.headers.get("x-version")).toBe("2");

    const byVersionId = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gatewayToken,
      body: { stable_id: stableId, ref: { version_id: v1VersionId }, variables: { name: "Ana" } },
    });
    expect(byVersionId.status).toBe(200);
    expect(byVersionId.json.version).toBe(1);
    expect(byVersionId.headers.get("x-content-digest")).toBe(v1Digest);

    const download = await call(server.base, "GET", `/v1/hub/download/${stableId}?version_id=${v2VersionId}`, {
      token: gatewayToken,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("x-content-digest")).toBe(v2Digest);
    expect(download.headers.get("x-version-id")).toBe(v2VersionId);
    expect(download.headers.get("x-stable-id")).toBe(stableId);
    expect(download.headers.get("x-version")).toBe("2");
    expect("sha256:" + sha256Hex(download.text)).toBe(v2Digest);
    expect(JSON.parse(download.text).content).toBe("Hello {{name}} v2");

    const downloadAlias = await call(server.base, "GET", `/v1/hub/download/${stableId}?alias=production`, {
      token: gatewayToken,
    });
    expect(downloadAlias.status).toBe(200);
    expect(downloadAlias.headers.get("x-content-digest")).toBe(v2Digest);

    const rollback = await call(server.base, "POST", `/v1/prompts/${stableId}/rollback`, {
      token: admin,
      body: { version: 1, expected_revision: 1, reason: "chg-005 rollback drill" },
    });
    expect(rollback.status).toBe(200);
    expect(rollback.json.version).toBe(1);
    const resolvedAfterRollback = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gatewayToken,
      body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolvedAfterRollback.status).toBe(200);
    expect(resolvedAfterRollback.json.version).toBe(1);
    expect(resolvedAfterRollback.headers.get("x-content-digest")).toBe(v1Digest);
    expect(resolvedAfterRollback.json.rendered_content).toBe("Hello Ana v1");

    const republish = await call(server.base, "POST", `/v1/prompts/${stableId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 2, reason: "chg-005 republish v2" },
    });
    expect(republish.status).toBe(200);
    expect(republish.json.version).toBe(2);

    const revoked = await call(server.base, "POST", `/v1/prompts/${stableId}/versions/2/revoke`, {
      token: admin,
      body: { reason: "chg-005 synthetic revoke" },
    });
    expect(revoked.status).toBe(201);
    expect(revoked.json.revoked).toBe(true);

    const resolveRevoked = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gatewayToken,
      body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    expect(resolveRevoked.status).toBe(410);
    expect(resolveRevoked.json.error.code).toBe("version_revoked");

    const downloadRevoked = await call(server.base, "GET", `/v1/hub/download/${stableId}?version_id=${v2VersionId}`, {
      token: gatewayToken,
    });
    expect(downloadRevoked.status).toBe(410);
    expect(downloadRevoked.json.error.code).toBe("version_revoked");

    const asset = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: gatewayToken });
    expect(asset.status).toBe(200);
    expect(asset.json.versions.find((v: any) => v.version === 2).revoked).toBe(true);
    expect(asset.json.versions.find((v: any) => v.version === 1).revoked).toBe(false);
    expect(asset.json.versions.find((v: any) => v.version === 2).is_latest).toBe(true);
    expect(asset.json.aliases.production.version).toBe(2);
  });

  it("rejects a tampered digest on Hub resolve/download with 409 digest_mismatch", async () => {
    const tamper = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "chg005-hub-tamper",
        title: "CHG-005 Hub Tamper",
        sharing_scope: "workspace",
        definition: { content: "tamper target", variables: [] },
      },
    });
    expect(tamper.status).toBe(201);
    const tamperId = tamper.json.stable_id;
    const originalDigest = tamper.json.content_digest;
    const wrong = "sha256:" + "0".repeat(64);
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec("DROP TRIGGER version_immutable_update");
    raw.prepare("UPDATE ai_asset_versions SET content_digest=? WHERE asset_id=? AND version=1").run(wrong, tamperId);
    raw.close();

    const resolveTampered = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gatewayToken,
      body: { stable_id: tamperId, ref: { version: 1 } },
    });
    expect(resolveTampered.status).toBe(409);
    expect(resolveTampered.json.error.code).toBe("digest_mismatch");
    const downloadTampered = await call(server.base, "GET", `/v1/hub/download/${tamperId}?version=1`, {
      token: gatewayToken,
    });
    expect(downloadTampered.status).toBe(409);
    expect(downloadTampered.json.error.code).toBe("digest_mismatch");

    const restore = new DatabaseSync(dbPath);
    restore.exec("PRAGMA busy_timeout=5000;");
    restore.prepare("UPDATE ai_asset_versions SET content_digest=? WHERE asset_id=? AND version=1").run(originalDigest, tamperId);
    restore.exec(
      "CREATE TRIGGER version_immutable_update BEFORE UPDATE ON ai_asset_versions BEGIN SELECT RAISE(ABORT,'immutable_version'); END;",
    );
    restore.close();
    const restored = await call(server.base, "GET", `/v1/hub/download/${tamperId}?version=1`, { token: gatewayToken });
    expect(restored.status).toBe(200);
    expect(restored.headers.get("x-content-digest")).toBe(originalDigest);
  });

  it("enforces Hub scopes and tenant isolation (403 without asset:resolve, 404 cross-tenant)", async () => {
    const reporter = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "chg005-reporter", scopes: ["execution:report"] },
    });
    expect(reporter.status).toBe(201);
    const deniedCatalog = await call(server.base, "GET", "/v1/hub/catalog", { token: reporter.json.token });
    expect(deniedCatalog.status).toBe(403);
    expect(deniedCatalog.json.error.code).toBe("permission_denied");
    const deniedResolve = await call(server.base, "POST", "/v1/hub/resolve", {
      token: reporter.json.token,
      body: { stable_id: stableId, ref: { version: 1 }, variables: { name: "Ana" } },
    });
    expect(deniedResolve.status).toBe(403);

    const unauth = await call(server.base, "GET", "/v1/hub/catalog");
    expect(unauth.status).toBe(401);

    const outsider = await mintToken("chg005-outsider", "outsider@example.test");
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec(
      "INSERT INTO organizations(id,name) VALUES('org-chg005-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-chg005-out','org-chg005-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-chg005-out','chg005-outsider','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-chg005-out','user-chg005-out','admin');",
    );
    raw.close();
    const me = await call(server.base, "GET", "/v1/me", { token: outsider });
    expect(me.status).toBe(200);
    expect(me.json.principal.workspace_id).toBe("ws-chg005-out");

    const crossAsset = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: outsider });
    expect(crossAsset.status).toBe(404);
    expect(crossAsset.json.error.code).toBe("asset_not_found");
    const crossResolve = await call(server.base, "POST", "/v1/hub/resolve", {
      token: outsider,
      body: { stable_id: stableId, ref: { version: 1 }, variables: { name: "Ana" } },
    });
    expect(crossResolve.status).toBe(404);
    const crossDownload = await call(server.base, "GET", `/v1/hub/download/${stableId}?version=1`, { token: outsider });
    expect(crossDownload.status).toBe(404);
    const crossCatalog = await call(server.base, "GET", "/v1/hub/catalog", { token: outsider });
    expect(crossCatalog.status).toBe(200);
    expect(crossCatalog.json.items.some((x: any) => x.stable_id === stableId)).toBe(false);
  });

  it("delivers asset.published with a verifiable HMAC signature in the self-hosted profile", async () => {
    const receiver = await startReceiver(tmpDir, certDir, "received.jsonl");
    try {
      const created = await call(server.base, "POST", "/v1/webhooks", {
        token: admin,
        body: { url: "https://example.invalid/hook", events: ["asset.published"] },
      });
      expect(created.status).toBe(201);
      const webhookId = created.json.id;
      const secret = created.json.secret;
      const raw = new DatabaseSync(dbPath);
      raw.exec("PRAGMA busy_timeout=5000;");
      raw.prepare("UPDATE webhook_endpoints SET url=? WHERE id=?").run(`https://127.0.0.1:${receiver.port}/hook`, webhookId);
      raw.close();

      const asset = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name: "chg005-webhook-prompt",
          title: "CHG-005 Webhook Prompt",
          sharing_scope: "workspace",
          definition: { content: "Webhook {{x}}", variables: [{ name: "x", type: "string", required: true }] },
        },
      });
      expect(asset.status).toBe(201);
      const published = await call(server.base, "POST", `/v1/prompts/${asset.json.id}/aliases/production`, {
        token: admin,
        body: { version: 1, expected_revision: 0, reason: "chg-005 webhook delivery" },
      });
      expect(published.status).toBe(200);

      let delivered = false;
      for (let i = 0; i < 100; i++) {
        const deliveries = await call(server.base, "GET", "/v1/webhook-deliveries", { token: admin });
        const row = deliveries.json.items.find((x: any) => x.status === "delivered" && x.url.includes(`:${receiver.port}`));
        if (row) {
          delivered = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(delivered).toBe(true);

      const lines = readFileSync(join(tmpDir, "received.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const last = lines[lines.length - 1];
      expect(last.body.event).toBe("asset.published");
      expect(last.body.asset_id).toBe(asset.json.id);
      const ts = String(last.headers["x-registry-timestamp"]);
      const expected = createHmac("sha256", secret).update(ts + "." + last.rawBody).digest("hex");
      expect(last.headers["x-registry-signature"]).toBe("v1=" + expected);
      expect(last.headers["x-registry-event-id"]).toBe(last.body.id);
    } finally {
      receiver.kill();
    }
  }, 40000);

  it("restarts the process, preserves Hub state and keeps serving the UI", async () => {
    await server.stop();
    server = await startServer(env);

    const index = await call(server.base, "GET", "/");
    expect(index.status).toBe(200);
    expect(index.text).toContain('<div id="root">');

    const ready = await call(server.base, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json.checks.ui).toBe("ok");
    expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);

    const asset = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: gatewayToken });
    expect(asset.status).toBe(200);
    expect(asset.json.latest_version).toBe(2);
    expect(asset.json.versions.find((v: any) => v.version === 2).revoked).toBe(true);
    expect(asset.json.versions.find((v: any) => v.version === 2).content_digest).toBe(v2Digest);
    expect(asset.json.versions.find((v: any) => v.version === 1).content_digest).toBe(v1Digest);
    expect(asset.json.aliases.production.version).toBe(2);

    const download = await call(server.base, "GET", `/v1/hub/download/${stableId}?version=1`, { token: gatewayToken });
    expect(download.status).toBe(200);
    expect(download.headers.get("x-content-digest")).toBe(v1Digest);
    expect("sha256:" + sha256Hex(download.text)).toBe(v1Digest);

    const catalog = await call(server.base, "GET", "/v1/hub/catalog?kind=prompt", { token: gatewayToken });
    expect(catalog.status).toBe(200);
    const item = catalog.json.items.find((x: any) => x.stable_id === stableId);
    expect(item.revoked_versions.some((r: any) => r.version === 2)).toBe(true);
  }, 40000);
});

describe("CHG-005 Cloudflare profile stays intact (bindings preserved)", () => {
  it("passes wrangler deploy --dry-run and local D1 migrations", () => {
    ensureBuild();
    const migrations = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 300000,
    });
    expect(migrations.status, migrations.stderr).toBe(0);
    const dryRun = spawnSync("npx", ["wrangler", "deploy", "--dry-run"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 300000,
    });
    expect(dryRun.status, dryRun.stderr).toBe(0);
    const out = String(dryRun.stdout) + String(dryRun.stderr);
    for (const binding of ["env.DB", "env.ASSETS", "env.EVENT_QUEUE", "env.AI"]) {
      expect(out).toContain(binding);
    }
  }, 120000);
});

function withDatabase(url: string, database: string): string {
  if (!url) return "";
  const parsed = new URL(url);
  parsed.pathname = "/" + database;
  return parsed.toString();
}

describe.skipIf(!pgAdminUrl)("CHG-005 self-hosted boot with PostgreSQL (Ramo 14)", () => {
  const dbName = `skills_chg005_pg_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const dbUrl = withDatabase(pgAdminUrl, dbName);
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-chg005-pg-"));
  const env = baseEnv(tmpDir, { SKILLS_STORE: "postgres", DATABASE_URL: dbUrl });

  beforeAll(async () => {
    ensureBuild();
    const admin = new pg.Pool({ connectionString: pgAdminUrl, max: 1 });
    try {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await admin.end();
    }
  }, 60000);

  afterAll(async () => {
    rmSync(tmpDir, { recursive: true, force: true });
    const admin = new pg.Pool({ connectionString: pgAdminUrl, max: 1 });
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60000);

  it("serves UI + API, runs the Hub journey and survives restart on PostgreSQL", async () => {
    let server = await startServer(env);
    try {
      const admin = await mintToken("chg005-pg-admin", adminEmail);
      const index = await call(server.base, "GET", "/");
      expect(index.status).toBe(200);
      expect(index.text).toContain('<div id="root">');

      const ready = await call(server.base, "GET", "/readyz");
      expect(ready.status).toBe(200);
      expect(ready.json.profile).toBe("selfhosted");
      expect(ready.json.checks.database).toBe("ok");
      expect(ready.json.checks.storage).toBe("ok");
      expect(ready.json.checks.ui).toBe("ok");
      expect(ready.json.checks.migrations).toBeGreaterThanOrEqual(2);

      const created = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name: "chg005-pg-prompt",
          title: "CHG-005 PG Prompt",
          sharing_scope: "workspace",
          definition: { content: "PG {{name}} v1", variables: [{ name: "name", type: "string", required: true }] },
        },
      });
      expect(created.status).toBe(201);
      const stableId = created.json.stable_id;
      const v1Digest = created.json.content_digest;

      const v2 = await call(server.base, "POST", `/v1/prompts/${stableId}/versions`, {
        token: admin,
        body: {
          expected_latest_version: 1,
          definition: { content: "PG {{name}} v2", variables: [{ name: "name", type: "string", required: true }] },
        },
      });
      expect(v2.status).toBe(201);
      const v2Digest = v2.json.content_digest;
      const v2VersionId = v2.json.version_id;

      const published = await call(server.base, "POST", `/v1/prompts/${stableId}/aliases/production`, {
        token: admin,
        body: { version: 2, expected_revision: 0, reason: "pg publish" },
      });
      expect(published.status).toBe(200);

      const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
        token: admin,
        body: { name: "chg005-pg-gateway", scopes: ["asset:resolve"] },
      });
      expect(resolver.status).toBe(201);
      const gateway = resolver.json.token;

      const catalog = await call(server.base, "GET", "/v1/hub/catalog?kind=prompt", { token: gateway });
      expect(catalog.status).toBe(200);
      const item = catalog.json.items.find((x: any) => x.stable_id === stableId);
      expect(item.latest_content_digest).toBe(v2Digest);
      expect(item.aliases.production.version).toBe(2);

      const resolved = await call(server.base, "POST", "/v1/hub/resolve", {
        token: gateway,
        body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" } },
      });
      expect(resolved.status).toBe(200);
      expect(resolved.json.version).toBe(2);
      expect(resolved.json.content_digest).toBe(v2Digest);
      expect(resolved.headers.get("x-content-digest")).toBe(v2Digest);

      const download = await call(server.base, "GET", `/v1/hub/download/${stableId}?version_id=${v2VersionId}`, {
        token: gateway,
      });
      expect(download.status).toBe(200);
      expect("sha256:" + sha256Hex(download.text)).toBe(v2Digest);

      const revoked = await call(server.base, "POST", `/v1/prompts/${stableId}/versions/2/revoke`, {
        token: admin,
        body: { reason: "pg revoke" },
      });
      expect(revoked.status).toBe(201);
      const resolveRevoked = await call(server.base, "POST", "/v1/hub/resolve", {
        token: gateway,
        body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" } },
      });
      expect(resolveRevoked.status).toBe(410);

      await server.stop();
      server = await startServer(env);
      const indexAfter = await call(server.base, "GET", "/");
      expect(indexAfter.status).toBe(200);
      const assetAfter = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: gateway });
      expect(assetAfter.status).toBe(200);
      expect(assetAfter.json.versions.find((v: any) => v.version === 2).revoked).toBe(true);
      expect(assetAfter.json.versions.find((v: any) => v.version === 1).content_digest).toBe(v1Digest);
    } finally {
      await server.stop();
    }
  }, 120000);
});
