#!/usr/bin/env node
// Behavioral probe for CHG-005 oracles (boot UI, Hub surface, profile isolation).
// Usage: node probe.mjs <repo-root> <boot|hub|profile>
// Boots the real self-hosted Node entrypoint (apps/selfhosted/main.ts) against a
// real SQLite database and a real filesystem bucket; no mocks.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";

const root = resolve(process.argv[2] ?? ".");
const suite = process.argv[3] ?? "boot";
const localSecret = "probe-chg005-secret-not-for-production-32bytes";
const adminEmail = "admin@example.test";
const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
}

function ensureUiBuilt() {
  if (existsSync(join(root, "dist/client/index.html"))) return;
  const res = spawnSync("npx", ["vite", "build"], { cwd: root, encoding: "utf8", timeout: 300000 });
  if (res.status !== 0) {
    throw new Error("vite build failed while preparing UI: " + String(res.stderr || res.stdout).slice(-1500));
  }
}

async function startServer(env) {
  const childEnv = { ...process.env, ...env };
  if (!("SKILLS_UI_DIR" in env)) delete childEnv.SKILLS_UI_DIR;
  const proc = spawn(process.execPath, ["apps/selfhosted/main.ts"], {
    cwd: root,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const port = await new Promise((resolvePort, reject) => {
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
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(base + "/healthz");
      if (r.ok) break;
    } catch {
      /* not ready yet */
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
  return { status: res.status, headers: res.headers, text, json };
}

async function mintLocal(sub, email) {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer("skills-api-selfhosted")
    .setAudience("skills-api")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(localSecret));
}

function baseEnv(tmp, extra = {}) {
  mkdirSync(tmp, { recursive: true });
  return {
    PORT: "0",
    HOST: "127.0.0.1",
    SKILLS_DB_PATH: join(tmp, "skills.sqlite"),
    SKILLS_ASSETS_DIR: join(tmp, "assets"),
    SELFHOSTED_JWT_SECRET: localSecret,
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

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function runBoot() {
  ensureUiBuilt();
  const tmp = mkdtempSync(join(tmpdir(), "probe-chg005-boot-"));
  try {
    const server = await startServer(baseEnv(tmp));
    try {
      const index = await call(server.base, "GET", "/");
      record(
        "boot-root-serves-ui-html",
        index.status === 200 &&
          (index.headers.get("content-type") ?? "").includes("text/html") &&
          index.text.includes('<div id="root">'),
        `status=${index.status} ct=${index.headers.get("content-type")}`,
      );

      const assetFiles = readdirSync(join(root, "dist/client/assets"));
      const jsFile = assetFiles.find((f) => f.endsWith(".js"));
      const cssFile = assetFiles.find((f) => f.endsWith(".css"));
      const js = await call(server.base, "GET", `/assets/${jsFile}`);
      record(
        "boot-asset-js",
        js.status === 200 && (js.headers.get("content-type") ?? "").includes("javascript") && js.text.length > 100,
        `status=${js.status} ct=${js.headers.get("content-type")}`,
      );
      const css = await call(server.base, "GET", `/assets/${cssFile}`);
      record(
        "boot-asset-css",
        css.status === 200 && (css.headers.get("content-type") ?? "").includes("text/css") && css.text.length > 10,
        `status=${css.status} ct=${css.headers.get("content-type")}`,
      );

      const spa = await call(server.base, "GET", "/prompts");
      record(
        "boot-spa-fallback",
        spa.status === 200 && (spa.headers.get("content-type") ?? "").includes("text/html") && spa.text.includes('<div id="root">'),
        `status=${spa.status}`,
      );

      const api = await call(server.base, "GET", "/v1/me");
      record(
        "boot-v1-not-intercepted",
        api.status === 401 && api.json?.error?.code === "authentication_required",
        `status=${api.status}`,
      );

      const health = await call(server.base, "GET", "/healthz");
      record("boot-healthz", health.status === 200 && health.json?.status === "ok", `status=${health.status}`);

      const ready = await call(server.base, "GET", "/readyz");
      record(
        "boot-readyz-profile-selfhosted",
        ready.status === 200 &&
          ready.json?.status === "ready" &&
          ready.json?.profile === "selfhosted" &&
          ready.json?.checks?.database === "ok" &&
          ready.json?.checks?.storage === "ok" &&
          ready.json?.checks?.ui === "ok" &&
          Number(ready.json?.checks?.migrations) >= 2,
        `status=${ready.status} body=${JSON.stringify(ready.json)}`,
      );
    } finally {
      await server.stop();
    }

    const emptyUi = join(tmp, "empty-ui");
    mkdirSync(emptyUi, { recursive: true });
    const noUi = await startServer(baseEnv(join(tmp, "noui"), { SKILLS_UI_DIR: emptyUi }));
    try {
      const rootRes = await call(noUi.base, "GET", "/");
      record(
        "boot-missing-ui-503-explicit",
        rootRes.status === 503 && rootRes.json?.error?.code === "ui_not_built",
        `status=${rootRes.status} body=${rootRes.text.slice(0, 120)}`,
      );
      const health = await call(noUi.base, "GET", "/healthz");
      record("boot-missing-ui-api-alive-healthz", health.status === 200, `status=${health.status}`);
      const api = await call(noUi.base, "GET", "/v1/me");
      record(
        "boot-missing-ui-api-alive-v1",
        api.status === 401 && api.json?.error?.code === "authentication_required",
        `status=${api.status}`,
      );
      const ready = await call(noUi.base, "GET", "/readyz");
      record(
        "boot-missing-ui-readyz-not-ready",
        ready.status === 503 && ready.json?.status === "not_ready" && ready.json?.checks?.ui === "missing",
        `status=${ready.status} body=${JSON.stringify(ready.json)}`,
      );
    } finally {
      await noUi.stop();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runHub() {
  ensureUiBuilt();
  const tmp = mkdtempSync(join(tmpdir(), "probe-chg005-hub-"));
  const server = await startServer(baseEnv(tmp));
  try {
    const admin = await mintLocal("hub-admin", adminEmail);
    const me = await call(server.base, "GET", "/v1/me", { token: admin });
    record("hub-admin-ready", me.status === 200 && me.json?.principal?.role === "admin", `status=${me.status}`);

    const created = await call(server.base, "POST", "/v1/prompts", {
      token: admin,
      body: {
        name: "hub-probe-prompt",
        title: "Hub Probe Prompt",
        sharing_scope: "workspace",
        definition: { content: "Hub {{name}} v1", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    const stableId = created.json?.stable_id;
    const v1Digest = created.json?.content_digest;
    const v1VersionId = created.json?.version_id;
    record("hub-prompt-v1-created", created.status === 201 && !!stableId, `status=${created.status}`);

    const v2 = await call(server.base, "POST", `/v1/prompts/${stableId}/versions`, {
      token: admin,
      body: {
        expected_latest_version: 1,
        notes: "v2",
        definition: { content: "Hub {{name}} v2", variables: [{ name: "name", type: "string", required: true }] },
      },
    });
    const v2Digest = v2.json?.content_digest;
    const v2VersionId = v2.json?.version_id;
    record("hub-prompt-v2-created", v2.status === 201 && v2.json?.version === 2, `status=${v2.status}`);

    const published = await call(server.base, "POST", `/v1/prompts/${stableId}/aliases/production`, {
      token: admin,
      body: { version: 2, expected_revision: 0, reason: "hub probe publish" },
    });
    record("hub-production-promoted", published.status === 200 && published.json?.version === 2, `status=${published.status}`);

    const skill = await call(server.base, "POST", "/v1/skills", {
      token: admin,
      body: {
        name: "hub-probe-skill",
        title: "Hub Probe Skill",
        sharing_scope: "workspace",
        definition: {
          description: "Synthetic skill for hub probe",
          body: "Follow the guide.",
          allowed_tools: [],
          assets: { "guide.md": { text_content: "# Hub probe guide" } },
        },
      },
    });
    record("hub-skill-created", skill.status === 201, `status=${skill.status}`);

    const resolver = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "hub-gateway", scopes: ["asset:resolve"] },
    });
    const reporter = await call(server.base, "POST", "/v1/admin/service-tokens", {
      token: admin,
      body: { name: "hub-reporter", scopes: ["execution:report"] },
    });
    const gateway = resolver.json?.token ?? "";
    record("hub-gateway-token-created", resolver.status === 201 && gateway.startsWith("reg_"), `status=${resolver.status}`);

    const catalog = await call(server.base, "GET", "/v1/hub/catalog?kind=prompt", { token: gateway });
    const item = catalog.json?.items?.find((x) => x.stable_id === stableId);
    record(
      "hub-catalog-lists-asset",
      catalog.status === 200 &&
        !!item &&
        item.latest_version === 2 &&
        item.latest_version_id === v2VersionId &&
        item.latest_content_digest === v2Digest &&
        item.aliases?.production?.version === 2 &&
        item.aliases?.production?.content_digest === v2Digest,
      `status=${catalog.status} item=${JSON.stringify(item)}`,
    );
    record(
      "hub-catalog-kind-filter",
      catalog.status === 200 && catalog.json.items.every((x) => x.type === "prompt"),
      `types=${catalog.json?.items?.map((x) => x.type).join(",")}`,
    );

    const page1 = await call(server.base, "GET", "/v1/hub/catalog?limit=1", { token: gateway });
    const cursor = page1.json?.next_cursor;
    const page2 = cursor ? await call(server.base, "GET", `/v1/hub/catalog?limit=1&cursor=${encodeURIComponent(cursor)}`, { token: gateway }) : null;
    record(
      "hub-catalog-pagination-deterministic",
      page1.status === 200 &&
        page1.json.items.length === 1 &&
        typeof cursor === "string" &&
        page2?.status === 200 &&
        page2.json.items.length === 1 &&
        page2.json.items[0].stable_id !== page1.json.items[0].stable_id,
      `p1=${page1.json?.items?.[0]?.stable_id} p2=${page2?.json?.items?.[0]?.stable_id}`,
    );

    const asset = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: gateway });
    const assetV2 = asset.json?.versions?.find((v) => v.version === 2);
    const assetV1 = asset.json?.versions?.find((v) => v.version === 1);
    record(
      "hub-asset-metadata",
      asset.status === 200 &&
        asset.json?.stable_id === stableId &&
        assetV2?.version_id === v2VersionId &&
        assetV2?.content_digest === v2Digest &&
        assetV2?.is_latest === true &&
        assetV2?.revoked === false &&
        assetV1?.version_id === v1VersionId &&
        asset.json?.aliases?.production?.version === 2,
      `status=${asset.status}`,
    );

    const resolved = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: stableId, ref: { alias: "production" }, variables: { name: "Ana" } },
    });
    record(
      "hub-resolve-alias-production",
      resolved.status === 200 &&
        resolved.json?.stable_id === stableId &&
        resolved.json?.version === 2 &&
        resolved.json?.version_id === v2VersionId &&
        resolved.json?.content_digest === v2Digest &&
        resolved.json?.definition_hash === v2Digest.slice("sha256:".length) &&
        resolved.json?.rendered_content === "Hub Ana v2" &&
        typeof resolved.json?.trace_id === "string" &&
        resolved.json?.definition?.content === "Hub {{name}} v2",
      `status=${resolved.status}`,
    );
    record(
      "hub-resolve-digest-headers",
      resolved.headers.get("x-content-digest") === v2Digest &&
        resolved.headers.get("x-version-id") === v2VersionId &&
        resolved.headers.get("x-stable-id") === stableId &&
        resolved.headers.get("x-version") === "2",
      `headers=${JSON.stringify(Object.fromEntries(resolved.headers))}`,
    );

    const resolvedByVersionId = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: stableId, ref: { version_id: v1VersionId }, variables: { name: "Ana" } },
    });
    record(
      "hub-resolve-by-version-id",
      resolvedByVersionId.status === 200 &&
        resolvedByVersionId.json?.version === 1 &&
        resolvedByVersionId.json?.content_digest === v1Digest &&
        resolvedByVersionId.headers.get("x-content-digest") === v1Digest,
      `status=${resolvedByVersionId.status}`,
    );

    const xor = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: stableId, ref: { version: 1, alias: "production" } },
    });
    record("hub-resolve-ref-xor-422", xor.status === 422 && xor.json?.error?.code === "validation_error", `status=${xor.status}`);

    const skillResolved = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: skill.json?.stable_id, ref: { version: 1 } },
    });
    record(
      "hub-resolve-skill-hydrated",
      skillResolved.status === 200 &&
        skillResolved.json?.type === "skill" &&
        skillResolved.json?.definition?.assets?.["guide.md"]?.text_content === "# Hub probe guide",
      `status=${skillResolved.status}`,
    );

    const download = await call(server.base, "GET", `/v1/hub/download/${stableId}?version_id=${v2VersionId}`, { token: gateway });
    record(
      "hub-download-bytes-and-digest",
      download.status === 200 &&
        download.headers.get("x-content-digest") === v2Digest &&
        download.headers.get("x-version-id") === v2VersionId &&
        download.headers.get("x-stable-id") === stableId &&
        download.headers.get("x-version") === "2" &&
        "sha256:" + sha256Hex(download.text) === v2Digest &&
        JSON.parse(download.text).content === "Hub {{name}} v2",
      `status=${download.status} digest=${download.headers.get("x-content-digest")}`,
    );

    const downloadAlias = await call(server.base, "GET", `/v1/hub/download/${stableId}?alias=production`, { token: gateway });
    record(
      "hub-download-by-alias",
      downloadAlias.status === 200 && downloadAlias.headers.get("x-content-digest") === v2Digest,
      `status=${downloadAlias.status}`,
    );

    const downloadXor = await call(server.base, "GET", `/v1/hub/download/${stableId}?version=1&alias=production`, { token: gateway });
    record("hub-download-ref-xor-422", downloadXor.status === 422, `status=${downloadXor.status}`);

    const revoked = await call(server.base, "POST", `/v1/prompts/${stableId}/versions/2/revoke`, {
      token: admin,
      body: { reason: "hub probe revoke" },
    });
    record("hub-revoke-v2", revoked.status === 201 && revoked.json?.revoked === true, `status=${revoked.status}`);

    const resolveRevoked = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: stableId, ref: { alias: "production" } },
    });
    record(
      "hub-resolve-revoked-410",
      resolveRevoked.status === 410 && resolveRevoked.json?.error?.code === "version_revoked",
      `status=${resolveRevoked.status}`,
    );
    const downloadRevoked = await call(server.base, "GET", `/v1/hub/download/${stableId}?version_id=${v2VersionId}`, { token: gateway });
    record(
      "hub-download-revoked-410",
      downloadRevoked.status === 410 && downloadRevoked.json?.error?.code === "version_revoked",
      `status=${downloadRevoked.status}`,
    );
    const assetAfter = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: gateway });
    record(
      "hub-asset-reflects-revoked",
      assetAfter.status === 200 && assetAfter.json?.versions?.find((v) => v.version === 2)?.revoked === true,
      `status=${assetAfter.status}`,
    );

    const scopeDenied = await call(server.base, "GET", "/v1/hub/catalog", { token: reporter.json?.token });
    const scopeDeniedResolve = await call(server.base, "POST", "/v1/hub/resolve", {
      token: reporter.json?.token,
      body: { stable_id: stableId, ref: { version: 1 } },
    });
    record(
      "hub-scope-missing-403",
      scopeDenied.status === 403 &&
        scopeDenied.json?.error?.code === "permission_denied" &&
        scopeDeniedResolve.status === 403,
      `catalog=${scopeDenied.status} resolve=${scopeDeniedResolve.status}`,
    );

    const unauth = await call(server.base, "GET", "/v1/hub/catalog");
    record("hub-unauthenticated-401", unauth.status === 401 && unauth.json?.error?.code === "authentication_required", `status=${unauth.status}`);

    const outsider = await mintLocal("hub-outsider", "outsider@example.test");
    const raw = new DatabaseSync(join(tmp, "skills.sqlite"));
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec(
      "INSERT INTO organizations(id,name) VALUES('org-hub-out','Out'); INSERT INTO workspaces(id,organization_id,name) VALUES('ws-hub-out','org-hub-out','Out'); INSERT INTO users(id,access_subject,email) VALUES('user-hub-out','hub-outsider','outsider@example.test'); INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('ws-hub-out','user-hub-out','admin');",
    );
    raw.close();
    const outsiderMe = await call(server.base, "GET", "/v1/me", { token: outsider });
    const crossAsset = await call(server.base, "GET", `/v1/hub/assets/${stableId}`, { token: outsider });
    const crossResolve = await call(server.base, "POST", "/v1/hub/resolve", {
      token: outsider,
      body: { stable_id: stableId, ref: { version: 1 }, variables: { name: "Ana" } },
    });
    const crossDownload = await call(server.base, "GET", `/v1/hub/download/${stableId}?version=1`, { token: outsider });
    record(
      "hub-cross-tenant-404",
      outsiderMe.status === 200 &&
        outsiderMe.json?.principal?.workspace_id !== me.json?.principal?.workspace_id &&
        crossAsset.status === 404 &&
        crossResolve.status === 404 &&
        crossDownload.status === 404,
      `asset=${crossAsset.status} resolve=${crossResolve.status} download=${crossDownload.status}`,
    );

    const missing = await call(server.base, "POST", "/v1/hub/resolve", {
      token: gateway,
      body: { stable_id: "00000000-0000-0000-0000-000000000000", ref: { version: 1 } },
    });
    record("hub-missing-stable-id-404", missing.status === 404 && missing.json?.error?.code === "asset_not_found", `status=${missing.status}`);
  } finally {
    await server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runProfile() {
  ensureUiBuilt();
  const tmp = mkdtempSync(join(tmpdir(), "probe-chg005-profile-"));
  try {
    const env = baseEnv(tmp, { SKILLS_STORE: "sqlite" });
    delete env.ACCESS_TEAM_DOMAIN;
    delete env.ACCESS_AUD;
    delete env.OIDC_ISSUER;
    delete env.OIDC_AUDIENCE;
    delete env.OIDC_JWKS_URL;
    const server = await startServer(env);
    try {
      const ready = await call(server.base, "GET", "/readyz");
      record(
        "profile-boot-without-cloudflare-env",
        ready.status === 200 &&
          ready.json?.status === "ready" &&
          ready.json?.profile === "selfhosted" &&
          ready.json?.checks?.database === "ok" &&
          ready.json?.checks?.storage === "ok" &&
          ready.json?.checks?.ui === "ok",
        `status=${ready.status} body=${JSON.stringify(ready.json)}`,
      );
      const index = await call(server.base, "GET", "/");
      record("profile-ui-served-same-host", index.status === 200 && index.text.includes('<div id="root">'), `status=${index.status}`);
      const me = await call(server.base, "GET", "/v1/me");
      record("profile-api-same-host", me.status === 401 && me.json?.error?.code === "authentication_required", `status=${me.status}`);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  if (suite === "boot") await runBoot();
  else if (suite === "hub") await runHub();
  else if (suite === "profile") await runProfile();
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
