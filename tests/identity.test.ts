import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const localSecret = "identity-local-test-secret-not-for-production-32b";
const adminEmail = "admin@example.test";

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

async function mintLocal(
  sub: string,
  email: string,
  opts: { secret?: string; issuer?: string; audience?: string; exp?: string | number | null } = {},
): Promise<string> {
  const jwt = new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer(opts.issuer ?? "skills-api-selfhosted")
    .setAudience(opts.audience ?? "skills-api")
    .setIssuedAt();
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "1h");
  return jwt.sign(new TextEncoder().encode(opts.secret ?? localSecret));
}

type JwksServer = {
  base: string;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  hits: (path: string) => number;
  stop: () => Promise<void>;
};

async function startJwksServer(): Promise<JwksServer> {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const keys = [{ ...jwk, kid: "identity-test-key", alg: "RS256", use: "sig" }];
  const counts: Record<string, number> = {};
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    counts[path] = (counts[path] ?? 0) + 1;
    if (path === "/.well-known/openid-configuration") {
      const base = `http://127.0.0.1:${(server.address() as any).port}`;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks.json` }));
      return;
    }
    if (path === "/jwks.json" || path === "/cdn-cgi/access/certs") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  return {
    base,
    privateKey,
    hits: (path: string) => counts[path] ?? 0,
    stop: () => new Promise<void>((res) => server.close(() => res())),
  };
}

async function mintOidc(
  jwks: JwksServer,
  opts: {
    sub?: string | null;
    email?: string | null;
    issuer?: string;
    audience?: string;
    kid?: string;
    exp?: number | null;
  } = {},
): Promise<string> {
  const payload: Record<string, unknown> = {};
  if (opts.email !== null) payload.email = opts.email ?? adminEmail;
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "identity-test-key" })
    .setIssuer(opts.issuer ?? jwks.base)
    .setAudience(opts.audience ?? "skills-api")
    .setIssuedAt();
  if (opts.sub !== null) jwt.setSubject(opts.sub ?? "oidc-admin");
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "1h");
  return jwt.sign(jwks.privateKey);
}

describe("CHG-002 pluggable OIDC identity (real HTTP + real SQLite + local JWKS)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-oidc-"));
  const dbPath = join(tmpDir, "skills.sqlite");
  const assetsDir = join(tmpDir, "assets");
  let jwks: JwksServer;
  let server: ServerHandle;

  beforeAll(async () => {
    jwks = await startJwksServer();
    server = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: dbPath,
      SKILLS_ASSETS_DIR: assetsDir,
      SELFHOSTED_JWT_SECRET: "",
      OIDC_ISSUER: jwks.base,
      OIDC_AUDIENCE: "skills-api",
      OIDC_JWKS_URL: `${jwks.base}/jwks.json`,
      OIDC_JWKS_TTL_SECONDS: "300",
      OIDC_CLOCK_TOLERANCE_SECONDS: "30",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      LOCAL_DEV_KEY: "",
    });
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    if (jwks) await jwks.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("accepts a valid OIDC token and bootstraps the admin with canonical (issuer, subject)", async () => {
    const token = await mintOidc(jwks);
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(200);
    expect(me.json.principal.role).toBe("admin");
    expect(me.json.principal.email).toBe(adminEmail);
    expect(me.json.principal.issuer).toBe(jwks.base);

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const row = raw.prepare("SELECT access_subject FROM users WHERE email=?").get(adminEmail) as any;
    raw.close();
    expect(row.access_subject).toBe(`${jwks.base}|oidc-admin`);
  });

  it("rejects an expired OIDC token with 401", async () => {
    const token = await mintOidc(jwks, { exp: Math.floor(Date.now() / 1000) - 120 });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
    expect(me.json.error.code).toBe("authentication_required");
  });

  it("rejects a token signed by the wrong issuer with 401", async () => {
    const token = await mintOidc(jwks, { issuer: "http://127.0.0.1:1/other-issuer" });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
  });

  it("rejects a token with the wrong audience with 401", async () => {
    const token = await mintOidc(jwks, { audience: "other-audience" });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
  });

  it("rejects a token without exp with 401", async () => {
    const token = await mintOidc(jwks, { exp: null });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
  });

  it("rejects a token with email but without an authenticated sub with 401", async () => {
    const token = await mintOidc(jwks, { sub: null });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
  });

  it("rejects alg:none and forged HS256 tokens with 401", async () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const noneToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      sub: "forged",
      email: adminEmail,
      iss: jwks.base,
      aud: "skills-api",
      exp: now + 3600,
    })}.`;
    const none = await call(server.base, "GET", "/v1/me", { token: noneToken });
    expect(none.status).toBe(401);

    const hsToken = await new SignJWT({ email: adminEmail })
      .setProtectedHeader({ alg: "HS256", kid: "identity-test-key" })
      .setSubject("forged")
      .setIssuer(jwks.base)
      .setAudience("skills-api")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("forged-hmac-secret-not-the-rsa-key"));
    const hs = await call(server.base, "GET", "/v1/me", { token: hsToken });
    expect(hs.status).toBe(401);
  });

  it("accepts 10s of clock skew inside tolerance and rejects 120s", async () => {
    const now = Math.floor(Date.now() / 1000);
    const within = await mintOidc(jwks, { exp: now - 10 });
    const ok = await call(server.base, "GET", "/v1/me", { token: within });
    expect(ok.status).toBe(200);

    const beyond = await mintOidc(jwks, { exp: now - 120 });
    const bad = await call(server.base, "GET", "/v1/me", { token: beyond });
    expect(bad.status).toBe(401);
  });

  it("rate-limits unknown kid JWKS refreshes per issuer and returns 401 without extra fetches", async () => {
    const before = jwks.hits("/jwks.json");
    for (let i = 0; i < 15; i++) {
      const token = await mintOidc(jwks, { kid: `unknown-kid-${i}` });
      const res = await call(server.base, "GET", "/v1/me", { token });
      expect(res.status).toBe(401);
    }
    const delta = jwks.hits("/jwks.json") - before;
    expect(delta).toBeGreaterThanOrEqual(1);
    expect(delta).toBeLessThanOrEqual(10);
  });
});

describe("CHG-002 OIDC discovery without explicit OIDC_JWKS_URL", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-discovery-"));
  let jwks: JwksServer;
  let server: ServerHandle;

  beforeAll(async () => {
    jwks = await startJwksServer();
    server = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: join(tmpDir, "skills.sqlite"),
      SKILLS_ASSETS_DIR: join(tmpDir, "assets"),
      SELFHOSTED_JWT_SECRET: "",
      OIDC_ISSUER: jwks.base,
      OIDC_AUDIENCE: "skills-api",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      LOCAL_DEV_KEY: "",
    });
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    if (jwks) await jwks.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves jwks_uri from /.well-known/openid-configuration", async () => {
    const token = await mintOidc(jwks);
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(200);
    expect(me.json.principal.role).toBe("admin");
    expect(jwks.hits("/.well-known/openid-configuration")).toBeGreaterThanOrEqual(1);
    expect(jwks.hits("/jwks.json")).toBeGreaterThanOrEqual(1);
  });
});

describe("CHG-002 local HS256 session requires exp", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-local-"));
  let server: ServerHandle;

  beforeAll(async () => {
    server = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: join(tmpDir, "skills.sqlite"),
      SKILLS_ASSETS_DIR: join(tmpDir, "assets"),
      SELFHOSTED_JWT_SECRET: localSecret,
      SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
      SELFHOSTED_JWT_AUDIENCE: "skills-api",
      OIDC_ISSUER: "",
      OIDC_AUDIENCE: "",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      LOCAL_DEV_KEY: "",
    });
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects a local HS256 token without exp with 401", async () => {
    const token = await mintLocal("local-noexp", adminEmail, { exp: null });
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(401);
  });

  it("accepts a local HS256 token with a valid exp and rejects wrong issuer/audience", async () => {
    const token = await mintLocal("local-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token });
    expect(me.status).toBe(200);
    expect(me.json.principal.role).toBe("admin");
    expect(me.json.principal.issuer).toBe("skills-api-selfhosted");

    const badIssuer = await mintLocal("local-admin", adminEmail, { issuer: "other-issuer" });
    expect((await call(server.base, "GET", "/v1/me", { token: badIssuer })).status).toBe(401);

    const badAudience = await mintLocal("local-admin", adminEmail, { audience: "other-audience" });
    expect((await call(server.base, "GET", "/v1/me", { token: badAudience })).status).toBe(401);
  });
});

describe("CHG-002 dev bypass lockdown", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-bypass-"));
  const devKey = "synthetic-local-dev-key";
  let prodServer: ServerHandle;
  let localServer: ServerHandle;

  beforeAll(async () => {
    prodServer = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: join(tmpDir, "prod.sqlite"),
      SKILLS_ASSETS_DIR: join(tmpDir, "prod-assets"),
      SELFHOSTED_JWT_SECRET: "",
      OIDC_ISSUER: "",
      OIDC_AUDIENCE: "",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      LOCAL_DEV_KEY: devKey,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
    });
    localServer = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: join(tmpDir, "local.sqlite"),
      SKILLS_ASSETS_DIR: join(tmpDir, "local-assets"),
      SELFHOSTED_JWT_SECRET: "",
      OIDC_ISSUER: "",
      OIDC_AUDIENCE: "",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "local",
      LOCAL_DEV_KEY: devKey,
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
    });
  }, 40000);

  afterAll(async () => {
    if (prodServer) await prodServer.stop();
    if (localServer) await localServer.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects x-local-dev-key when APP_ENV=production", async () => {
    const res = await call(prodServer.base, "GET", "/v1/me", { headers: { "x-local-dev-key": devKey } });
    expect(res.status).toBe(401);
    expect(res.json.error.code).toBe("authentication_required");
  });

  it("accepts the dev key only on localhost with APP_ENV=local", async () => {
    const viaLocalhost = await call(`http://localhost:${localServer.port}`, "GET", "/v1/me", {
      headers: { "x-local-dev-key": devKey },
    });
    expect(viaLocalhost.status).toBe(200);
    expect(viaLocalhost.json.principal.role).toBe("admin");

    const viaLoopbackIp = await call(localServer.base, "GET", "/v1/me", {
      headers: { "x-local-dev-key": devKey },
    });
    expect(viaLoopbackIp.status).toBe(401);

    const wrongKey = await call(`http://localhost:${localServer.port}`, "GET", "/v1/me", {
      headers: { "x-local-dev-key": "wrong-key" },
    });
    expect(wrongKey.status).toBe(401);
  });
});

describe("CHG-002 single bootstrap and cross-workspace isolation", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-bootstrap-"));
  const dbPath = join(tmpDir, "skills.sqlite");
  let server: ServerHandle;

  beforeAll(async () => {
    server = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: dbPath,
      SKILLS_ASSETS_DIR: join(tmpDir, "assets"),
      SELFHOSTED_JWT_SECRET: localSecret,
      SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
      SELFHOSTED_JWT_AUDIENCE: "skills-api",
      OIDC_ISSUER: "",
      OIDC_AUDIENCE: "",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      LOCAL_DEV_KEY: "",
    });
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bootstraps only the configured admin and blocks a second bootstrap", async () => {
    const admin = await mintLocal("bootstrap-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    expect(me.status).toBe(200);
    expect(me.json.principal.role).toBe("admin");
    const adminWorkspace = me.json.principal.workspace_id;

    const unlisted = await mintLocal("bootstrap-other", "other@example.test");
    const denied = await call(server.base, "GET", "/v1/me", { token: unlisted });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe("identity_not_provisioned");

    const secondAdmin = await mintLocal("bootstrap-admin-2", adminEmail);
    const second = await call(server.base, "GET", "/v1/me", { token: secondAdmin });
    expect(second.status).toBe(403);
    expect(second.json.error.code).toBe("identity_not_provisioned");

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const count = raw.prepare("SELECT COUNT(*) AS count FROM users").get() as any;
    raw.close();
    expect(Number(count.count)).toBe(1);

    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "identity-cross-ws",
        title: "Cross Workspace Target",
        sharing_scope: "workspace",
        definition: { content: "cross workspace {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);

    const outsider = await mintLocal("outsider-identity", "outsider@example.test");
    const raw2 = new DatabaseSync(dbPath);
    raw2.exec("PRAGMA busy_timeout=5000;");
    raw2.exec(
      "INSERT INTO organizations(id,name) VALUES('org-id-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-id-out','org-id-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-id-out','outsider-identity','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-id-out','user-id-out','admin');",
    );
    raw2.close();

    const foreignSelection = await call(server.base, "GET", "/v1/me", {
      token: outsider,
      headers: { "x-workspace-id": adminWorkspace },
    });
    expect([401, 404]).toContain(foreignSelection.status);

    const own = await call(server.base, "GET", "/v1/me", { token: outsider });
    expect(own.status).toBe(200);
    expect(own.json.principal.workspace_id).toBe("ws-id-out");

    const read = await call(server.base, "GET", `/v1/prompts/${created.json.id}`, { token: outsider });
    expect(read.status).toBe(404);
    expect(read.json.error.code).toBe("asset_not_found");
  });
});

describe("CHG-002 service tokens with scopes, expiry and revocation", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-tokens-"));
  let server: ServerHandle;
  let admin: string;
  let promptId = "";

  beforeAll(async () => {
    server = await startServer({
      PORT: "0",
      HOST: "127.0.0.1",
      SKILLS_DB_PATH: join(tmpDir, "skills.sqlite"),
      SKILLS_ASSETS_DIR: join(tmpDir, "assets"),
      SELFHOSTED_JWT_SECRET: localSecret,
      SELFHOSTED_JWT_ISSUER: "skills-api-selfhosted",
      SELFHOSTED_JWT_AUDIENCE: "skills-api",
      OIDC_ISSUER: "",
      OIDC_AUDIENCE: "",
      OIDC_JWKS_URL: "",
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      APP_ENV: "production",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      LOCAL_DEV_KEY: "",
    });
    admin = await mintLocal("tokens-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    expect(me.status).toBe(200);
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "identity-token-prompt",
        title: "Token Prompt",
        sharing_scope: "workspace",
        definition: { content: "token prompt {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    expect(created.status).toBe(201);
    promptId = created.json.id;
    const published = await call(server.base, "POST", `/v1/prompts/${promptId}/aliases/production`, {
      token: admin,
      body: { version: 1, expected_revision: 0, reason: "identity token test" },
    });
    expect(published.status).toBe(200);
  }, 40000);

  afterAll(async () => {
    if (server) await server.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces asset:resolve vs execution:report, revocation and expiry", async () => {
    const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "identity-resolver", scopes: ["asset:resolve"] },
    });
    expect(resolver.status).toBe(201);
    expect(resolver.json.token.startsWith("reg_")).toBe(true);

    const resolved = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolver.json.token,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    expect(resolved.status).toBe(200);
    const traceId = resolved.json.trace_id;

    const reportDenied = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: resolver.json.token,
      body: { status: "success" },
    });
    expect(reportDenied.status).toBe(403);
    expect(reportDenied.json.error.code).toBe("permission_denied");

    const reporter = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "identity-reporter", scopes: ["execution:report"] },
    });
    expect(reporter.status).toBe(201);
    const reported = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: reporter.json.token,
      body: { status: "success", model: "synthetic-model", latency_ms: 5 },
    });
    expect(reported.status).toBe(200);

    const expired = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "identity-expired", scopes: ["asset:resolve"], expires_at: "2020-01-01T00:00:00.000Z" },
    });
    expect(expired.status).toBe(201);
    const expiredResolve = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: expired.json.token,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    expect(expiredResolve.status).toBe(401);

    const revoked = await call(server.base, "DELETE", `/v1/admin/service-tokens/${resolver.json.id}`, {
      token: admin,
    });
    expect(revoked.status).toBe(204);
    const afterRevoke = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolver.json.token,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    expect(afterRevoke.status).toBe(401);
  });
});

describe("CHG-002 Cloudflare Access adapter (local JWKS, no Cloudflare account)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "skills-identity-access-"));
  let jwks: JwksServer;

  beforeAll(async () => {
    jwks = await startJwksServer();
  });

  afterAll(async () => {
    if (jwks) await jwks.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies Access-shaped tokens via ACCESS_TEAM_DOMAIN and ACCESS_AUD", async () => {
    const { accessProvider } = await import("../src/server/identity/access.ts");
    const env = {
      ACCESS_TEAM_DOMAIN: jwks.base,
      ACCESS_AUD: "access-aud-synthetic",
    } as any;

    const token = await new SignJWT({ email: "access-user@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "identity-test-key" })
      .setSubject("access-subject-1")
      .setIssuer(jwks.base)
      .setAudience("access-aud-synthetic")
      .setExpirationTime("1h")
      .sign(jwks.privateKey);
    const identity = await accessProvider.verify(token, env);
    expect(identity).not.toBeNull();
    expect(identity?.issuer).toBe(jwks.base);
    expect(identity?.subject).toBe("access-subject-1");
    expect(identity?.email).toBe("access-user@example.test");
    expect(jwks.hits("/cdn-cgi/access/certs")).toBeGreaterThanOrEqual(1);

    const wrongAud = await new SignJWT({ email: "access-user@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "identity-test-key" })
      .setSubject("access-subject-1")
      .setIssuer(jwks.base)
      .setAudience("wrong-access-aud")
      .setExpirationTime("1h")
      .sign(jwks.privateKey);
    expect(await accessProvider.verify(wrongAud, env)).toBeNull();

    const noExp = await new SignJWT({ email: "access-user@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "identity-test-key" })
      .setSubject("access-subject-1")
      .setIssuer(jwks.base)
      .setAudience("access-aud-synthetic")
      .sign(jwks.privateKey);
    expect(await accessProvider.verify(noExp, env)).toBeNull();

    expect(await accessProvider.verify(token, { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" } as any)).toBeNull();
  });
});
