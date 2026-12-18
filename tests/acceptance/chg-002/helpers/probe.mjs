#!/usr/bin/env node
// Behavioral probe for CHG-002 identity oracles.
// Usage: node probe.mjs <repo-root> <identity|bootstrap|scope>
// Boots the real self-hosted Node entrypoint against a real SQLite database and
// a local JWKS server (synthetic RSA key), then prints PASS/FAIL lines.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const root = resolve(process.argv[2] ?? ".");
const suite = process.argv[3] ?? "identity";
const localSecret = "probe-local-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
}

async function startJwks() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const keys = [{ ...jwk, kid: "probe-key", alg: "RS256", use: "sig" }];
  const hits = { jwks: 0, discovery: 0 };
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/.well-known/openid-configuration") {
      hits.discovery += 1;
      const base = `http://127.0.0.1:${server.address().port}`;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks.json` }));
      return;
    }
    if (path === "/jwks.json" || path === "/cdn-cgi/access/certs") {
      hits.jwks += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    privateKey,
    hits,
    stop: () => new Promise((r) => server.close(() => r())),
  };
}

async function startServer(env) {
  const proc = spawn(process.execPath, ["apps/selfhosted/main.ts"], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const port = await new Promise((resolvePort, reject) => {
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
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + "/healthz");
      if (r.ok) break;
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    base,
    stop: async () => {
      if (proc.exitCode !== null) return;
      proc.kill("SIGTERM");
      await new Promise((res) => {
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

async function call(base, method, path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function mintOidc(jwks, opts = {}) {
  const payload = {};
  if (opts.email !== null) payload.email = opts.email ?? adminEmail;
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "probe-key" })
    .setIssuer(opts.issuer ?? jwks.base)
    .setAudience(opts.audience ?? "skills-api")
    .setIssuedAt();
  if (opts.sub !== null) jwt.setSubject(opts.sub ?? "oidc-admin");
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "1h");
  return jwt.sign(jwks.privateKey);
}

async function mintLocal(sub, email, opts = {}) {
  const jwt = new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer(opts.issuer ?? "skills-api-selfhosted")
    .setAudience(opts.audience ?? "skills-api")
    .setIssuedAt();
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "1h");
  return jwt.sign(new TextEncoder().encode(opts.secret ?? localSecret));
}

function baseEnv(tmp, extra = {}) {
  mkdirSync(tmp, { recursive: true });
  return {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_DB_PATH: join(tmp, "skills.sqlite"),
    SKILLS_ASSETS_DIR: join(tmp, "assets"),
    SELFHOSTED_JWT_SECRET: "",
    OIDC_ISSUER: "",
    OIDC_AUDIENCE: "",
    OIDC_JWKS_URL: "",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    LOCAL_DEV_KEY: "",
    APP_ENV: "production",
    ...extra,
  };
}

async function runIdentity() {
  const tmp = mkdtempSync(join(tmpdir(), "probe-identity-"));
  const jwks = await startJwks();
  try {
    const server = await startServer(
      baseEnv(tmp, {
        OIDC_ISSUER: jwks.base,
        OIDC_AUDIENCE: "skills-api",
        OIDC_JWKS_URL: `${jwks.base}/jwks.json`,
        OIDC_JWKS_TTL_SECONDS: "300",
        OIDC_CLOCK_TOLERANCE_SECONDS: "30",
        BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      }),
    );
    try {
      const valid = await call(server.base, "GET", "/v1/me", { token: await mintOidc(jwks) });
      record(
        "oidc-valid-token",
        valid.status === 200 && valid.json?.principal?.role === "admin" && valid.json?.principal?.issuer === jwks.base,
        `status=${valid.status}`,
      );
      const expired = await call(server.base, "GET", "/v1/me", {
        token: await mintOidc(jwks, { exp: Math.floor(Date.now() / 1000) - 120 }),
      });
      record("oidc-expired-token", expired.status === 401, `status=${expired.status}`);
      const wrongIss = await call(server.base, "GET", "/v1/me", {
        token: await mintOidc(jwks, { issuer: "http://127.0.0.1:1/other-issuer" }),
      });
      record("oidc-wrong-issuer", wrongIss.status === 401, `status=${wrongIss.status}`);
      const wrongAud = await call(server.base, "GET", "/v1/me", {
        token: await mintOidc(jwks, { audience: "other-audience" }),
      });
      record("oidc-wrong-audience", wrongAud.status === 401, `status=${wrongAud.status}`);
      const noExp = await call(server.base, "GET", "/v1/me", { token: await mintOidc(jwks, { exp: null }) });
      record("oidc-missing-exp", noExp.status === 401, `status=${noExp.status}`);
      const noSub = await call(server.base, "GET", "/v1/me", { token: await mintOidc(jwks, { sub: null }) });
      record("oidc-email-without-sub", noSub.status === 401, `status=${noSub.status}`);

      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const noneToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({
        sub: "forged",
        email: adminEmail,
        iss: jwks.base,
        aud: "skills-api",
        exp: now + 3600,
      })}.`;
      const none = await call(server.base, "GET", "/v1/me", { token: noneToken });
      record("oidc-alg-none-rejected", none.status === 401, `status=${none.status}`);
      const hsToken = await new SignJWT({ email: adminEmail })
        .setProtectedHeader({ alg: "HS256", kid: "probe-key" })
        .setSubject("forged")
        .setIssuer(jwks.base)
        .setAudience("skills-api")
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode("forged-hmac-secret-not-the-rsa-key"));
      const hs = await call(server.base, "GET", "/v1/me", { token: hsToken });
      record("oidc-hs256-forged-rejected", hs.status === 401, `status=${hs.status}`);

      const skewOk = await call(server.base, "GET", "/v1/me", {
        token: await mintOidc(jwks, { exp: Math.floor(Date.now() / 1000) - 10 }),
      });
      record("oidc-skew-10s-within-tolerance", skewOk.status === 200, `status=${skewOk.status}`);
      const skewBad = await call(server.base, "GET", "/v1/me", {
        token: await mintOidc(jwks, { exp: Math.floor(Date.now() / 1000) - 120 }),
      });
      record("oidc-skew-120s-rejected", skewBad.status === 401, `status=${skewBad.status}`);

      const before = jwks.hits.jwks;
      let all401 = true;
      for (let i = 0; i < 15; i++) {
        const res = await call(server.base, "GET", "/v1/me", { token: await mintOidc(jwks, { kid: `unknown-${i}` }) });
        if (res.status !== 401) all401 = false;
      }
      const delta = jwks.hits.jwks - before;
      record("oidc-unknown-kid-burst-401", all401, `all401=${all401}`);
      record("oidc-unknown-kid-rate-limit", delta >= 1 && delta <= 10, `jwks_fetches=${delta}`);
    } finally {
      await server.stop();
    }

    const localServer = await startServer(
      baseEnv(join(tmp, "local"), {
        SELFHOSTED_JWT_SECRET: localSecret,
        BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      }),
    );
    try {
      const noExp = await call(localServer.base, "GET", "/v1/me", {
        token: await mintLocal("local-noexp", adminEmail, { exp: null }),
      });
      record("local-missing-exp-rejected", noExp.status === 401, `status=${noExp.status}`);
      const ok = await call(localServer.base, "GET", "/v1/me", { token: await mintLocal("local-admin", adminEmail) });
      record("local-valid-exp-accepted", ok.status === 200 && ok.json?.principal?.role === "admin", `status=${ok.status}`);
      const badIss = await call(localServer.base, "GET", "/v1/me", {
        token: await mintLocal("local-admin", adminEmail, { issuer: "other-issuer" }),
      });
      record("local-wrong-issuer", badIss.status === 401, `status=${badIss.status}`);
      const badAud = await call(localServer.base, "GET", "/v1/me", {
        token: await mintLocal("local-admin", adminEmail, { audience: "other-audience" }),
      });
      record("local-wrong-audience", badAud.status === 401, `status=${badAud.status}`);
    } finally {
      await localServer.stop();
    }

    const devKey = "probe-local-dev-key";
    const prodServer = await startServer(
      baseEnv(join(tmp, "prod"), {
        APP_ENV: "production",
        LOCAL_DEV_KEY: devKey,
        BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      }),
    );
    try {
      const res = await call(prodServer.base, "GET", "/v1/me", { headers: { "x-local-dev-key": devKey } });
      record("dev-bypass-inactive-in-production", res.status === 401, `status=${res.status}`);
    } finally {
      await prodServer.stop();
    }

    const localDevServer = await startServer(
      baseEnv(join(tmp, "dev"), {
        APP_ENV: "local",
        LOCAL_DEV_KEY: devKey,
        BOOTSTRAP_ADMIN_EMAIL: adminEmail,
      }),
    );
    try {
      const viaLocalhost = await call(`http://localhost:${localDevServer.port}`, "GET", "/v1/me", {
        headers: { "x-local-dev-key": devKey },
      });
      record("dev-bypass-active-local-localhost", viaLocalhost.status === 200, `status=${viaLocalhost.status}`);
      const viaIp = await call(localDevServer.base, "GET", "/v1/me", { headers: { "x-local-dev-key": devKey } });
      record("dev-bypass-rejected-non-localhost", viaIp.status === 401, `status=${viaIp.status}`);
    } finally {
      await localDevServer.stop();
    }
  } finally {
    await jwks.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runBootstrap() {
  const tmp = mkdtempSync(join(tmpdir(), "probe-bootstrap-"));
  const dbPath = join(tmp, "skills.sqlite");
  const server = await startServer(
    baseEnv(tmp, {
      SELFHOSTED_JWT_SECRET: localSecret,
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
    }),
  );
  try {
    // Unlisted email must be rejected while the users table is still empty,
    // so the BOOTSTRAP_ADMIN_EMAIL allowlist is exercised before the first admin.
    const unlisted = await call(server.base, "GET", "/v1/me", {
      token: await mintLocal("bootstrap-other", "other@example.test"),
    });
    record(
      "bootstrap-unlisted-email-403",
      unlisted.status === 403 && unlisted.json?.error?.code === "identity_not_provisioned",
      `status=${unlisted.status} code=${unlisted.json?.error?.code}`,
    );

    const admin = await mintLocal("bootstrap-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    record("bootstrap-first-admin", me.status === 200 && me.json?.principal?.role === "admin", `status=${me.status}`);
    const adminWs = me.json?.principal?.workspace_id;

    const second = await call(server.base, "GET", "/v1/me", {
      token: await mintLocal("bootstrap-admin-2", adminEmail),
    });
    record(
      "bootstrap-second-admin-403",
      second.status === 403 && second.json?.error?.code === "identity_not_provisioned",
      `status=${second.status} code=${second.json?.error?.code}`,
    );

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const count = raw.prepare("SELECT COUNT(*) AS count FROM users").get();
    raw.close();
    record("bootstrap-single-user-row", Number(count.count) === 1, `users=${count.count}`);

    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "probe-cross-ws",
        title: "Probe Cross Workspace",
        sharing_scope: "workspace",
        definition: { content: "probe {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    record("bootstrap-admin-can-create-asset", created.status === 201, `status=${created.status}`);

    const raw2 = new DatabaseSync(dbPath);
    raw2.exec("PRAGMA busy_timeout=5000;");
    raw2.exec(
      "INSERT INTO organizations(id,name) VALUES('org-probe-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-probe-out','org-probe-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-probe-out','probe-outsider','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-probe-out','user-probe-out','admin');",
    );
    raw2.close();

    const outsider = await mintLocal("probe-outsider", "outsider@example.test");
    const foreign = await call(server.base, "GET", "/v1/me", {
      token: outsider,
      headers: { "x-workspace-id": adminWs },
    });
    record(
      "cross-workspace-header-foreign-rejected",
      foreign.status === 401 || foreign.status === 404,
      `status=${foreign.status}`,
    );
    const own = await call(server.base, "GET", "/v1/me", { token: outsider });
    record(
      "cross-workspace-own-membership-ok",
      own.status === 200 && own.json?.principal?.workspace_id === "ws-probe-out",
      `status=${own.status}`,
    );
    const read = await call(server.base, "GET", `/v1/prompts/${created.json?.id}`, { token: outsider });
    record("cross-workspace-asset-hidden-404", read.status === 404, `status=${read.status}`);
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runScope() {
  const tmp = mkdtempSync(join(tmpdir(), "probe-scope-"));
  const dbPath = join(tmp, "skills.sqlite");
  const server = await startServer(
    baseEnv(tmp, {
      SELFHOSTED_JWT_SECRET: localSecret,
      BOOTSTRAP_ADMIN_EMAIL: adminEmail,
    }),
  );
  try {
    const admin = await mintLocal("scope-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    record("scope-admin-ready", me.status === 200, `status=${me.status}`);
    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "probe-scope-prompt",
        title: "Probe Scope Prompt",
        sharing_scope: "workspace",
        definition: { content: "scope {{x}}", variables: [{ name: "x", type: "string", required: true }] },
      },
    });
    const promptId = created.json?.id;
    const published = await call(server.base, "POST", `/v1/prompts/${promptId}/aliases/production`, {
      token: admin,
      body: { version: 1, expected_revision: 0, reason: "probe scope publish" },
    });
    record("scope-asset-published", published.status === 200, `status=${published.status}`);

    const legacy = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "legacy", scopes: ["resolve"] },
    });
    record("scope-legacy-scope-rejected", legacy.status === 422, `status=${legacy.status}`);

    const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "probe-resolver", scopes: ["asset:resolve"] },
    });
    record(
      "scope-token-created-reg-prefix",
      resolver.status === 201 && String(resolver.json?.token ?? "").startsWith("reg_"),
      `status=${resolver.status}`,
    );
    const resolverToken = resolver.json?.token ?? "";
    const resolved = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolverToken,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    record("scope-asset-resolve-allowed", resolved.status === 200, `status=${resolved.status}`);
    const traceId = resolved.json?.trace_id;

    const reportDenied = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: resolverToken,
      body: { status: "success" },
    });
    record(
      "scope-missing-execution-report-403",
      reportDenied.status === 403 && reportDenied.json?.error?.code === "permission_denied",
      `status=${reportDenied.status}`,
    );

    const reporter = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "probe-reporter", scopes: ["execution:report"] },
    });
    const reported = await call(server.base, "POST", `/v1/executions/${traceId}`, {
      token: reporter.json?.token,
      body: { status: "success", model: "synthetic-model", latency_ms: 5 },
    });
    record("scope-execution-report-allowed", reported.status === 200, `status=${reported.status}`);

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA busy_timeout=5000;");
    const row = raw.prepare("SELECT token_hash FROM service_tokens WHERE id=?").get(resolver.json?.id);
    raw.close();
    const expectedHash = createHash("sha256").update(resolverToken, "utf8").digest("hex");
    record(
      "scope-token-stored-as-sha256",
      !!row && row.token_hash === expectedHash && row.token_hash !== resolverToken,
      `hash_match=${row?.token_hash === expectedHash}`,
    );

    const expired = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "probe-expired", scopes: ["asset:resolve"], expires_at: "2020-01-01T00:00:00.000Z" },
    });
    const expiredResolve = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: expired.json?.token,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    record("scope-expired-token-401", expiredResolve.status === 401, `status=${expiredResolve.status}`);

    const revoked = await call(server.base, "DELETE", `/v1/admin/service-tokens/${resolver.json?.id}`, {
      token: admin,
    });
    const afterRevoke = await call(server.base, "POST", `/v1/prompts/${promptId}/resolve`, {
      token: resolverToken,
      body: { ref: { alias: "production" }, variables: { x: "Ana" } },
    });
    record(
      "scope-revoked-token-401",
      revoked.status === 204 && afterRevoke.status === 401,
      `revoke=${revoked.status} resolve=${afterRevoke.status}`,
    );
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  if (suite === "identity") await runIdentity();
  else if (suite === "bootstrap") await runBootstrap();
  else if (suite === "scope") await runScope();
  else {
    console.log(`FAIL probe: unknown suite ${suite}`);
    process.exit(2);
  }
} catch (error) {
  record("probe-runtime", false, String(error));
}
const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`FAIL probe(${suite}): ${failed.length} check(s) failed`);
  process.exit(1);
}
console.log(`PASS probe(${suite}): ${results.length} checks green`);
