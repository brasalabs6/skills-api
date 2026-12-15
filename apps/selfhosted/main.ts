import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { app } from "../../src/worker.ts";
import type { Env } from "../../src/types.ts";
import { SqliteD1 } from "../../src/selfhosted/sqlite-d1.ts";
import { FsBucket } from "../../src/selfhosted/fs-bucket.ts";
import { applyMigrations } from "../../src/selfhosted/migrate.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const migrationsDir = resolve(repoRoot, "migrations");

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const dbPath = process.env.SKILLS_DB_PATH ?? resolve(repoRoot, "data/skills.sqlite");
const assetsDir = process.env.SKILLS_ASSETS_DIR ?? resolve(repoRoot, "data/assets");

const db = new SqliteD1(dbPath);
const migrationsApplied = applyMigrations(db, migrationsDir);
const assets = new FsBucket(assetsDir);

const env = {
  DB: db as unknown as Env["DB"],
  ASSETS: assets as unknown as Env["ASSETS"],
  AI: {
    run: async () => {
      throw new Error("ai_unavailable_in_selfhosted_profile");
    },
  } as unknown as Env["AI"],
  EVENT_QUEUE: {
    send: async () => {},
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
  PROFILE: "selfhosted",
} as Env;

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
    const response = await app.fetch(request, env, {} as ExecutionContext);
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
  console.log(JSON.stringify({ event: "selfhosted.listening", host, port: actualPort, migrations: migrationsApplied }));
});

const shutdown = () => {
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
