import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { app } from "../../src/worker.ts";
import type { Env } from "../../src/types.ts";
import type { Store } from "../../src/server/store/port.ts";
import { SqliteD1 } from "../../src/selfhosted/sqlite-d1.ts";
import { PgStore } from "../../src/selfhosted/pg-store.ts";
import { applyPostgresMigrations } from "../../src/selfhosted/pg-migrate.ts";
import { FsBucket } from "../../src/selfhosted/fs-bucket.ts";
import { StaticUi } from "../../src/selfhosted/static-ui.ts";
import { applyMigrations } from "../../src/selfhosted/migrate.ts";
import { processEvent, sweep } from "../../src/server/async.ts";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const migrationsDir = resolve(repoRoot, "migrations");
const postgresMigrationsDir = resolve(repoRoot, "migrations/postgres");

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const dbPath = process.env.SKILLS_DB_PATH ?? resolve(repoRoot, "data/skills.sqlite");
const assetsDir = process.env.SKILLS_ASSETS_DIR ?? resolve(repoRoot, "data/assets");
const uiDir = process.env.SKILLS_UI_DIR ?? resolve(repoRoot, "dist/client");
const storeKind = (process.env.SKILLS_STORE ?? "sqlite").trim().toLowerCase();
const sweepIntervalMs = Math.max(50, Number(process.env.SELFHOSTED_SWEEP_INTERVAL_MS ?? 1000) || 1000);

if (storeKind !== "sqlite" && storeKind !== "postgres") {
  console.error(JSON.stringify({ event: "selfhosted.config_error", message: "invalid SKILLS_STORE", value: storeKind }));
  process.exit(1);
}

let db: Store;
let migrationsApplied: number;
let pgPool: pg.Pool | null = null;

if (storeKind === "postgres") {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error(JSON.stringify({ event: "selfhosted.config_error", message: "DATABASE_URL required when SKILLS_STORE=postgres" }));
    process.exit(1);
  }
  try {
    pgPool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    await pgPool.query("SELECT 1");
  } catch (error) {
    console.error(JSON.stringify({ event: "selfhosted.config_error", message: "postgres_unavailable", detail: String(error) }));
    process.exit(1);
  }
  try {
    migrationsApplied = await applyPostgresMigrations(pgPool, postgresMigrationsDir);
  } catch (error) {
    console.error(JSON.stringify({ event: "selfhosted.migration_error", message: String(error) }));
    await pgPool.end().catch(() => {});
    process.exit(1);
  }
  db = new PgStore(databaseUrl);
} else {
  const sqlite = new SqliteD1(dbPath);
  migrationsApplied = applyMigrations(sqlite, migrationsDir);
  db = sqlite;
}

const assets = new FsBucket(assetsDir);
const ui = new StaticUi(uiDir);

let sweepRunning: Promise<void> | null = null;
const runSweep = (): Promise<void> => {
  if (sweepRunning) return sweepRunning;
  sweepRunning = sweep(env)
    .catch((error) => {
      console.error(JSON.stringify({ event: "selfhosted.sweep_error", message: String(error) }));
    })
    .finally(() => {
      sweepRunning = null;
    });
  return sweepRunning;
};

const env = {
  DB: db,
  ASSETS: assets as unknown as Env["ASSETS"],
  UI: ui,
  AI: {
    run: async () => {
      throw new Error("ai_unavailable_in_selfhosted_profile");
    },
  } as unknown as Env["AI"],
  EVENT_QUEUE: {
    send: async (message: { event_id: string }) => {
      await processEvent(env, message.event_id);
    },
  } as unknown as Env["EVENT_QUEUE"],
  APP_ENV: process.env.APP_ENV ?? "production",
  AI_MODEL: process.env.AI_MODEL ?? "",
  ACCESS_TEAM_DOMAIN: process.env.ACCESS_TEAM_DOMAIN ?? "",
  ACCESS_AUD: process.env.ACCESS_AUD ?? "",
  WEBHOOK_ENCRYPTION_KEY: process.env.WEBHOOK_ENCRYPTION_KEY,
  BOOTSTRAP_ADMIN_EMAIL: process.env.BOOTSTRAP_ADMIN_EMAIL,
  LOCAL_DEV_KEY: process.env.LOCAL_DEV_KEY ?? "",
  SELFHOSTED_JWT_SECRET: process.env.SELFHOSTED_JWT_SECRET,
  SELFHOSTED_JWT_ISSUER: process.env.SELFHOSTED_JWT_ISSUER ?? "skills-api-selfhosted",
  SELFHOSTED_JWT_AUDIENCE: process.env.SELFHOSTED_JWT_AUDIENCE ?? "skills-api",
  SELFHOSTED_JWT_CLOCK_TOLERANCE_SECONDS: process.env.SELFHOSTED_JWT_CLOCK_TOLERANCE_SECONDS,
  OIDC_ISSUER: process.env.OIDC_ISSUER ?? "",
  OIDC_AUDIENCE: process.env.OIDC_AUDIENCE ?? "",
  OIDC_JWKS_URL: process.env.OIDC_JWKS_URL ?? "",
  OIDC_JWKS_TTL_SECONDS: process.env.OIDC_JWKS_TTL_SECONDS,
  OIDC_CLOCK_TOLERANCE_SECONDS: process.env.OIDC_CLOCK_TOLERANCE_SECONDS,
  OIDC_JWKS_RATE_LIMIT: process.env.OIDC_JWKS_RATE_LIMIT,
  PROFILE: "selfhosted",
  STORE_KIND: storeKind,
} as Env;

const sweepTimer = setInterval(() => {
  void runSweep();
}, sweepIntervalMs);
sweepTimer.unref();

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) headers.append(key, item);
      else headers.set(key, value);
    }
    const method = req.method ?? "GET";
    let body: Uint8Array | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (chunks.length) body = new Uint8Array(Buffer.concat(chunks));
    }
    const request = new Request(url, { method, headers, body });
    const pathname = url.pathname;
    const isApiRoute = pathname === "/healthz" || pathname === "/readyz" || pathname === "/mcp" || pathname.startsWith("/v1/") || pathname === "/v1";
    const uiResponse = isApiRoute || (method !== "GET" && method !== "HEAD") ? null : await ui.serve(pathname);
    const response = uiResponse ?? (await app.fetch(request, env, {} as ExecutionContext));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
  } catch (error) {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { code: "internal_error", message: "internal_error", details: {} } }));
    console.error(JSON.stringify({ event: "selfhosted.request_error", message: String(error) }));
  }
});

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  console.log(
    JSON.stringify({
      event: "selfhosted.listening",
      host,
      port: actualPort,
      store: storeKind,
      migrations: migrationsApplied,
      ui_dir: uiDir,
      sweep_interval_ms: sweepIntervalMs,
    }),
  );
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(sweepTimer);
  const finish = async () => {
    try {
      await sweepRunning;
    } catch {
      /* sweep errors already logged */
    }
    try {
      await db.close();
    } catch {
      /* already closed */
    }
    if (pgPool) {
      try {
        await pgPool.end();
      } catch {
        /* already closed */
      }
    }
    process.exit(0);
  };
  server.close(() => {
    void finish();
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
