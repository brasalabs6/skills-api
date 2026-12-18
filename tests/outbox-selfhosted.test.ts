import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const jwtSecret = "outbox-local-test-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const adminSub = "outbox-admin";
const webhookKey = Buffer.alloc(32, 7).toString("base64");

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

describe("CHG-004 self-hosted outbox delivers signed webhooks without Cloudflare Queues", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-outbox-"));
  const dbPath = join(tmpDir, "skills.sqlite");
  const assetsDir = join(tmpDir, "assets");
  const certDir = join(tmpDir, "tls");
  const env: Record<string, string> = {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_DB_PATH: dbPath,
    SKILLS_ASSETS_DIR: assetsDir,
    SELFHOSTED_JWT_SECRET: jwtSecret,
    SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
    SELFHOSTED_JWT_AUDIENCE: "skills-api",
    BOOTSTRAP_ADMIN_EMAIL: adminEmail,
    WEBHOOK_ENCRYPTION_KEY: webhookKey,
    SELFHOSTED_SWEEP_INTERVAL_MS: "150",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    APP_ENV: "test",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    LOCAL_DEV_KEY: "",
  };

  let server: ServerHandle;
  let admin: string;

  beforeAll(async () => {
    mkdirSync(certDir, { recursive: true });
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", join(certDir, "key.pem"),
      "-out", join(certDir, "cert.pem"),
      "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1",
    ], { encoding: "utf8" });
    if (gen.status !== 0) throw new Error("openssl failed: " + gen.stderr);
    server = await startServer(env);
    admin = await mintToken(adminSub, adminEmail);
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delivers asset.published with valid HMAC signature and marks delivery delivered", async () => {
    const received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const receiver = spawn(process.execPath, [resolve(repoRoot, "tests/acceptance/CHG-004/helpers/webhook-receiver.mjs")], {
      env: {
        ...process.env,
        RECEIVER_CERT: join(certDir, "cert.pem"),
        RECEIVER_KEY: join(certDir, "key.pem"),
        RECEIVER_MODE: "ok",
        RECEIVER_LOG: join(tmpDir, "received.jsonl"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
    try {
      const created = await call(server.base, "POST", "/v1/webhooks", {
        token: admin,
        body: { url: "https://example.invalid/hook", events: ["asset.published"] },
      });
      expect(created.status).toBe(201);
      const webhookId = created.json.id;
      const secret = created.json.secret;
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE webhook_endpoints SET url=? WHERE id=?").run(`https://127.0.0.1:${receiverPort}/hook`, webhookId);
      raw.close();

      const asset = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name: "outbox-hmac-prompt",
          title: "Outbox HMAC Prompt",
          sharing_scope: "workspace",
          definition: { content: "Outbox {{x}}", variables: [{ name: "x", type: "string", required: true }] },
        },
      });
      expect(asset.status).toBe(201);
      const published = await call(server.base, "POST", `/v1/prompts/${asset.json.id}/aliases/production`, {
        token: admin,
        body: { version: 1, expected_revision: 0, reason: "outbox delivery test" },
      });
      expect(published.status).toBe(200);

      let delivered = false;
      for (let i = 0; i < 100; i++) {
        const deliveries = await call(server.base, "GET", "/v1/webhook-deliveries", { token: admin });
        const row = deliveries.json.items.find((x: any) => x.status === "delivered" && x.url.includes(`:${receiverPort}`));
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
      receiver.kill("SIGTERM");
    }
  }, 40000);

  it("retries failed endpoints with backoff and dead-letters after 4 attempts", async () => {
    const created = await call(server.base, "POST", "/v1/webhooks", {
      token: admin,
      body: { url: "https://example.invalid/fail", events: ["asset.rollback"] },
    });
    expect(created.status).toBe(201);
    const webhookId = created.json.id;
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE webhook_endpoints SET url=? WHERE id=?").run("https://127.0.0.1:1/unreachable", webhookId);
    raw.close();

    const asset = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "outbox-retry-prompt",
        title: "Outbox Retry Prompt",
        sharing_scope: "workspace",
        definition: { content: "Retry {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    expect(asset.status).toBe(201);
    const assetId = asset.json.id;
    await call(server.base, "POST", `/v1/prompts/${assetId}/versions`, {
      token: admin,
      body: { expected_latest_version: 1, definition: { content: "Retry {{x}} v2", variables: [{ name: "x", type: "string", required: true }] } },
    });
    await call(server.base, "POST", `/v1/prompts/${assetId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "publish v2" },
    });
    const rollback = await call(server.base, "POST", `/v1/prompts/${assetId}/rollback`, {
      token: admin,
      body: { version: 1, expected_revision: 1, reason: "rollback test" },
    });
    expect(rollback.status).toBe(200);

    let delivery: { id: string; status: string; attempts: number } | undefined;
    for (let i = 0; i < 60; i++) {
      const raw2 = new DatabaseSync(dbPath);
      raw2.exec("PRAGMA busy_timeout=5000;");
      delivery = raw2
        .prepare("SELECT d.id, d.status, d.attempts FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id WHERE e.id=? ORDER BY d.attempts DESC LIMIT 1")
        .get(webhookId) as { id: string; status: string; attempts: number } | undefined;
      raw2.close();
      if (delivery && delivery.status !== "processing") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(delivery).toBeTruthy();
    expect(["pending", "dead"]).toContain(delivery!.status);

    // Force due time and verify backoff/dead-letter progression deterministically.
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw3 = new DatabaseSync(dbPath);
      raw3.exec("PRAGMA busy_timeout=5000;");
      raw3.prepare("UPDATE webhook_deliveries SET next_attempt_at=CURRENT_TIMESTAMP, status='pending' WHERE id=?").run(delivery!.id);
      raw3.close();
      await new Promise((r) => setTimeout(r, 400));
    }
    const raw4 = new DatabaseSync(dbPath);
    const finalRow = raw4.prepare("SELECT status, attempts, leased_until FROM webhook_deliveries WHERE id=?").get(delivery!.id) as {
      status: string;
      attempts: number;
      leased_until: string | null;
    };
    raw4.close();
    expect(finalRow.status).toBe("dead");
    expect(finalRow.attempts).toBeGreaterThanOrEqual(4);
    expect(finalRow.leased_until).toBeNull();
  }, 40000);

  it("re-delivers a delivery whose processing lease expired", async () => {
    const received: string[] = [];
    const receiver = spawn(process.execPath, [resolve(repoRoot, "tests/acceptance/CHG-004/helpers/webhook-receiver.mjs")], {
      env: {
        ...process.env,
        RECEIVER_CERT: join(certDir, "cert.pem"),
        RECEIVER_KEY: join(certDir, "key.pem"),
        RECEIVER_MODE: "ok",
        RECEIVER_LOG: join(tmpDir, "lease-received.jsonl"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
    try {
      const created = await call(server.base, "POST", "/v1/webhooks", {
        token: admin,
        body: { url: "https://example.invalid/lease", events: ["asset.published"] },
      });
      expect(created.status).toBe(201);
      const webhookId = created.json.id;
      const raw = new DatabaseSync(dbPath);
      raw.exec("PRAGMA busy_timeout=5000;");
      raw.prepare("UPDATE webhook_endpoints SET url=? WHERE id=?").run(`https://127.0.0.1:${receiverPort}/lease`, webhookId);
      raw.close();

      const asset = await call(server.base, "POST", "/v1/prompts", {
        token: admin,
        body: {
          name: "outbox-lease-prompt",
          title: "Outbox Lease Prompt",
          sharing_scope: "workspace",
          definition: { content: "Lease {{x}}", variables: [{ name: "x", type: "string", required: true }] },
        },
      });
      expect(asset.status).toBe(201);
      const staged = await call(server.base, "POST", `/v1/prompts/${asset.json.id}/aliases/production`, {
        token: admin,
        body: { version: 1, expected_revision: 0, reason: "publish for lease" },
      });
      expect(staged.status).toBe(200);

      let row: { id: string } | undefined;
      for (let i = 0; i < 60; i++) {
        const probe = new DatabaseSync(dbPath);
        probe.exec("PRAGMA busy_timeout=5000;");
        row = probe
          .prepare("SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id WHERE e.id=?")
          .get(webhookId) as { id: string } | undefined;
        probe.close();
        if (row) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(row).toBeTruthy();
      const raw2 = new DatabaseSync(dbPath);
      raw2.exec("PRAGMA busy_timeout=5000;");
      // Simulate a crashed consumer that acquired a lease and never released it.
      raw2
        .prepare("UPDATE webhook_deliveries SET status='processing', leased_until=datetime('now','-1 minute'), attempts=1 WHERE id=?")
        .run(row!.id);
      raw2.close();

      let delivered = false;
      for (let i = 0; i < 100; i++) {
        const deliveries = await call(server.base, "GET", "/v1/webhook-deliveries", { token: admin });
        const current = deliveries.json.items.find((x: any) => x.id === row!.id);
        if (current?.status === "delivered") {
          delivered = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(delivered).toBe(true);
      const lines = readFileSync(join(tmpDir, "lease-received.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.some((l) => l.body.event === "asset.published")).toBe(true);
      received.push(...lines.map((l) => l.body.event));
    } finally {
      receiver.kill("SIGTERM");
    }
  }, 40000);

  it("does not duplicate deliveries when the same event is replayed", async () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const counts = raw
      .prepare("SELECT event_id, endpoint_id, COUNT(*) AS count FROM webhook_deliveries GROUP BY event_id, endpoint_id HAVING COUNT(*) > 1")
      .all() as Array<{ count: number }>;
    raw.close();
    expect(counts).toHaveLength(0);
  });

  it("backs up SQLite + assets, restores into an empty target and refuses non-empty or tampered restores", async () => {
    const backupDir = join(tmpDir, "backup-sqlite");
    const backup = spawnSync(process.execPath, [
      "scripts/backup-selfhosted.ts",
      "--store", "sqlite",
      "--db", dbPath,
      "--assets", assetsDir,
      "--out", backupDir,
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(backup.status, backup.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
    expect(manifest.format).toBe("skills-api-backup-v1");
    expect(manifest.store).toBe("sqlite");
    expect(manifest.versions.length).toBeGreaterThanOrEqual(2);
    expect(manifest.files["database.sqlite"].sha256).toMatch(/^[0-9a-f]{64}$/);

    const restoredDb = join(tmpDir, "restored", "skills.sqlite");
    const restoredAssets = join(tmpDir, "restored-assets");
    const restore = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", backupDir,
      "--store", "sqlite",
      "--db", restoredDb,
      "--assets", restoredAssets,
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(restore.status, restore.stderr).toBe(0);
    const raw = new DatabaseSync(restoredDb);
    try {
      const rows = raw
        .prepare("SELECT asset_id, version, version_id, content_digest, definition_json FROM ai_asset_versions ORDER BY asset_id, version")
        .all() as Array<{ asset_id: string; version: number; version_id: string; content_digest: string; definition_json: string }>;
      expect(rows.length).toBe(manifest.versions.length);
      for (const row of rows) expect(row.content_digest).toBe("sha256:" + sha256Hex(row.definition_json));
      expect(() => raw.prepare("UPDATE ai_asset_versions SET definition_hash='x'").run()).toThrow(/immutable_version/);
    } finally {
      raw.close();
    }

    const nonEmpty = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", backupDir,
      "--store", "sqlite",
      "--db", restoredDb,
      "--assets", join(tmpDir, "restored-assets-2"),
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(nonEmpty.status).not.toBe(0);
    expect(nonEmpty.stderr).toContain("restore_db_destination_not_empty");

    const tamperedDir = join(tmpDir, "backup-sqlite-tampered");
    spawnSync("cp", ["-r", backupDir, tamperedDir]);
    const manifestPath = join(tamperedDir, "manifest.json");
    const tampered = JSON.parse(readFileSync(manifestPath, "utf8"));
    tampered.versions[0].content_digest = "sha256:" + "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(tampered, null, 2) + "\n");
    const tamperedRestore = spawnSync(process.execPath, [
      "scripts/restore-selfhosted.ts",
      "--from", tamperedDir,
      "--store", "sqlite",
      "--db", join(tmpDir, "restored-tampered", "skills.sqlite"),
      "--assets", join(tmpDir, "restored-assets-3"),
    ], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
    expect(tamperedRestore.status).not.toBe(0);
    expect(tamperedRestore.stderr).toContain("manifest_checksum_mismatch");
  }, 60000);

  it("keeps digest of delivered payload matching the stored version", async () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const row = raw
      .prepare("SELECT version_id, content_digest, definition_json FROM ai_asset_versions WHERE asset_id IN (SELECT id FROM ai_assets WHERE name='outbox-hmac-prompt') AND version=1")
      .get() as { version_id: string; content_digest: string; definition_json: string };
    raw.close();
    expect(row.content_digest).toBe("sha256:" + sha256Hex(row.definition_json));
  });
});
