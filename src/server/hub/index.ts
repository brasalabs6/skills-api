import { Hono } from "hono";
import type { Context } from "hono";
import type { Vars } from "../../types.ts";
import { p } from "../auth.ts";
import { ApiError, hydrateSkill, parse, render, uid } from "../core.ts";
import { verifySkillFiles } from "../importexport.ts";
import { digestHeaders, findAssetBy, getVersion, isRevoked, requireHubResolveScope, verifyVersionDigest } from "./shared.ts";

const r = new Hono<Vars>();
type C = Context<Vars>;

const ALIASES = ["staging", "production"] as const;
type AliasName = (typeof ALIASES)[number];

function encodeCursor(updatedAt: string, id: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ u: updatedAt, i: id }));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(raw: string): { u: string; i: string } {
  try {
    const padded = raw.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.u !== "string" || typeof parsed?.i !== "string") throw new Error("shape");
    return { u: parsed.u, i: parsed.i };
  } catch {
    throw new ApiError("validation_error", 422, { field: "cursor" });
  }
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return 30;
  if (!/^\d+$/.test(raw)) throw new ApiError("validation_error", 422, { field: "limit" });
  const n = Number(raw);
  if (n < 1 || n > 100) throw new ApiError("validation_error", 422, { field: "limit" });
  return n;
}

function parseKind(raw: string | undefined): "prompt" | "skill" | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "prompt" || raw === "skill") return raw;
  throw new ApiError("validation_error", 422, { field: "kind" });
}

async function aliasesOf(c: C, assetId: string): Promise<Record<string, unknown>> {
  const rows = await c.env.DB.prepare(
    "SELECT al.alias, al.version, al.revision, al.action, al.reason, al.moved_at, v.version_id, v.content_digest FROM ai_asset_aliases al JOIN ai_asset_versions v ON v.asset_id=al.asset_id AND v.version=al.version WHERE al.asset_id=? ORDER BY al.alias ASC",
  )
    .bind(assetId)
    .all<any>();
  const out: Record<string, unknown> = {};
  for (const row of rows.results) {
    out[row.alias] = {
      version: row.version,
      version_id: row.version_id,
      content_digest: row.content_digest,
      revision: row.revision,
      action: row.action,
      reason: row.reason,
      moved_at: row.moved_at,
    };
  }
  return out;
}

async function revokedVersionsOf(c: C, assetId: string) {
  const rows = await c.env.DB.prepare(
    "SELECT version, version_id, reason, revoked_at FROM ai_asset_version_revocations WHERE asset_id=? ORDER BY version ASC",
  )
    .bind(assetId)
    .all<any>();
  return rows.results.map((x) => ({ version: x.version, version_id: x.version_id, reason: x.reason, revoked_at: x.revoked_at }));
}

r.get("/catalog", async (c) => {
  const who = p(c);
  requireHubResolveScope(who);
  const kind = parseKind(c.req.query("kind"));
  const limit = parseLimit(c.req.query("limit"));
  const cursorRaw = c.req.query("cursor");
  const cursor = cursorRaw ? decodeCursor(cursorRaw) : null;

  const where: string[] = ["a.workspace_id=?", "a.status='active'"];
  const binds: unknown[] = [who.workspace_id];
  if (who.kind === "service") {
    where.push("a.sharing_scope='workspace'");
  } else {
    where.push("(a.sharing_scope='workspace' OR a.created_by=? OR a.owner_user_id=? OR ?='admin')");
    binds.push(who.id, who.id, who.role);
  }
  if (kind) {
    where.push("a.type=?");
    binds.push(kind);
  }
  if (cursor) {
    where.push("(a.updated_at < ? OR (a.updated_at = ? AND a.id > ?))");
    binds.push(cursor.u, cursor.u, cursor.i);
  }
  const rows = await c.env.DB.prepare(
    `SELECT a.*, l.version_id AS latest_version_id FROM ai_assets a LEFT JOIN ai_asset_latest l ON l.asset_id=a.id WHERE ${where.join(" AND ")} ORDER BY a.updated_at DESC, a.id ASC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<any>();

  const page = rows.results.slice(0, limit);
  const hasMore = rows.results.length > limit;
  const items = [];
  for (const row of page) {
    const latestVersion = await c.env.DB.prepare(
      "SELECT version, version_id, content_digest FROM ai_asset_versions WHERE asset_id=? AND version=?",
    )
      .bind(row.id, row.latest_version)
      .first<any>();
    items.push({
      stable_id: row.id,
      name: row.name,
      type: row.type,
      title: row.title,
      description: row.description ?? "",
      sharing_scope: row.sharing_scope,
      latest_version: row.latest_version,
      latest_version_id: latestVersion?.version_id ?? row.latest_version_id ?? null,
      latest_content_digest: latestVersion?.content_digest ?? null,
      aliases: await aliasesOf(c, row.id),
      revoked_versions: await revokedVersionsOf(c, row.id),
      updated_at: row.updated_at,
    });
  }
  const last = page[page.length - 1];
  const next_cursor = hasMore && last ? encodeCursor(String(last.updated_at), String(last.id)) : null;
  return c.json({ items, next_cursor });
});

r.get("/assets/:stableId", async (c) => {
  const who = p(c);
  requireHubResolveScope(who);
  const asset = await findAssetBy(c.env, who, { stableId: c.req.param("stableId") }, false);
  const versions = await c.env.DB.prepare(
    "SELECT v.version, v.version_id, v.content_digest, v.definition_hash, v.notes, v.created_at, CASE WHEN l.version_id=v.version_id THEN 1 ELSE 0 END AS is_latest, CASE WHEN r.version_id IS NOT NULL THEN 1 ELSE 0 END AS revoked FROM ai_asset_versions v LEFT JOIN ai_asset_latest l ON l.asset_id=v.asset_id LEFT JOIN ai_asset_version_revocations r ON r.version_id=v.version_id WHERE v.asset_id=? ORDER BY v.version DESC",
  )
    .bind(asset.id)
    .all<any>();
  const latest = await c.env.DB.prepare("SELECT version, version_id FROM ai_asset_latest WHERE asset_id=?").bind(asset.id).first<any>();
  return c.json({
    stable_id: asset.id,
    name: asset.name,
    type: asset.type,
    title: asset.title,
    description: asset.description ?? "",
    sharing_scope: asset.sharing_scope,
    status: asset.status,
    tags: parse(asset.tags_json, []),
    latest_version: asset.latest_version,
    latest_version_id: latest?.version_id ?? null,
    versions: versions.results.map((v) => ({
      version: v.version,
      version_id: v.version_id,
      content_digest: v.content_digest,
      definition_hash: v.definition_hash,
      notes: v.notes,
      created_at: v.created_at,
      is_latest: !!v.is_latest,
      revoked: !!v.revoked,
    })),
    aliases: await aliasesOf(c, asset.id),
  });
});

async function resolveRef(c: C, asset: any, ref: any) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw new ApiError("validation_error", 422, { field: "ref" });
  const provided = (ref.version !== undefined ? 1 : 0) + (ref.version_id !== undefined ? 1 : 0) + (ref.alias !== undefined ? 1 : 0);
  if (provided !== 1) throw new ApiError("validation_error", 422, { field: "ref" });
  if (ref.alias !== undefined) {
    if (typeof ref.alias !== "string" || !ALIASES.includes(ref.alias as AliasName)) throw new ApiError("alias_not_found", 404);
    const alias = await c.env.DB.prepare("SELECT version FROM ai_asset_aliases WHERE asset_id=? AND alias=?").bind(asset.id, ref.alias).first<{ version: number }>();
    if (!alias) throw new ApiError("alias_not_found", 404);
    return getVersion(c.env, asset.id, alias.version);
  }
  if (ref.version_id !== undefined) {
    if (typeof ref.version_id !== "string" || !ref.version_id) throw new ApiError("validation_error", 422, { field: "version_id" });
    const row = await c.env.DB.prepare("SELECT * FROM ai_asset_versions WHERE asset_id=? AND version_id=?").bind(asset.id, ref.version_id).first<any>();
    if (!row) throw new ApiError("version_not_found", 404);
    return row;
  }
  return getVersion(c.env, asset.id, Number(ref.version));
}

r.post("/resolve", async (c) => {
  const start = Date.now();
  const who = p(c);
  requireHubResolveScope(who);
  const b = await c.req.json<any>();
  if (typeof b?.stable_id !== "string" || !b.stable_id) throw new ApiError("validation_error", 422, { field: "stable_id" });
  const asset = await findAssetBy(c.env, who, { stableId: b.stable_id });
  const resolved = await resolveRef(c, asset, b.ref);
  if (await isRevoked(c.env, asset.id, resolved.version)) throw new ApiError("version_revoked", 410, { version: resolved.version });
  await verifyVersionDigest(resolved);
  const d = parse<any>(resolved.definition_json, {});
  if (asset.type === "skill") await verifySkillFiles(c.env, asset.id, resolved.version, d);
  const trace_id = uid();
  const definition = asset.type === "skill" ? await hydrateSkill(c.env, d) : d;
  const refLabel = b.ref.alias !== undefined ? String(b.ref.alias) : b.ref.version_id !== undefined ? String(b.ref.version_id) : String(b.ref.version);
  const response: any = {
    stable_id: asset.id,
    name: asset.name,
    type: asset.type,
    requested_ref: refLabel,
    version: resolved.version,
    version_id: resolved.version_id,
    content_digest: resolved.content_digest,
    definition_hash: resolved.definition_hash,
    trace_id,
    definition,
  };
  if (asset.type === "prompt") response.rendered_content = render(d.content, d.variables ?? [], b.variables ?? {});
  await c.env.DB.prepare(
    "INSERT INTO ai_asset_executions(id,workspace_id,asset_id,requested_ref,resolved_version,definition_hash,trace_id,caller_app,environment,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?,'resolved',?)",
  )
    .bind(uid(), who.workspace_id, asset.id, response.requested_ref, resolved.version, resolved.definition_hash, trace_id, String(b.caller_app ?? ""), String(b.environment ?? ""), Date.now() - start)
    .run();
  for (const [k, v] of Object.entries(digestHeaders(asset, resolved))) c.header(k, v);
  return c.json(response);
});

r.get("/download/:stableId", async (c) => {
  const who = p(c);
  requireHubResolveScope(who);
  const asset = await findAssetBy(c.env, who, { stableId: c.req.param("stableId") }, true);
  const versionParam = c.req.query("version");
  const versionIdParam = c.req.query("version_id");
  const aliasParam = c.req.query("alias");
  const provided = (versionParam !== undefined ? 1 : 0) + (versionIdParam !== undefined ? 1 : 0) + (aliasParam !== undefined ? 1 : 0);
  if (provided !== 1) throw new ApiError("validation_error", 422, { field: "version|version_id|alias" });
  const ref: any = {};
  if (versionParam !== undefined) ref.version = Number(versionParam);
  if (versionIdParam !== undefined) ref.version_id = versionIdParam;
  if (aliasParam !== undefined) ref.alias = aliasParam;
  const v = await resolveRef(c, asset, ref);
  if (await isRevoked(c.env, asset.id, v.version)) throw new ApiError("version_revoked", 410, { version: v.version });
  await verifyVersionDigest(v);
  if (asset.type === "skill") await verifySkillFiles(c.env, asset.id, v.version, parse<any>(v.definition_json, {}));
  return new Response(String(v.definition_json), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...digestHeaders(asset, v) },
  });
});

export default r;
