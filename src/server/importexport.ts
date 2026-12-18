import type { Env, Principal } from "../types.ts";
import type { StoreStatement } from "./store/port.ts";
import { ApiError, aud, canonical, contentDigest, dbError, hydrateSkill, json, normalizeSkill, parse, sha256, uid, validateDefinition } from "./core.ts";

export type ExportRef = { version?: number; version_id?: string; alias?: string };
export type SkillFileRow = { filename: string; r2_key: string; sha256: string; size_bytes: number; mime: string };

export async function readSkillFiles(env: Env, assetId: string, version: number): Promise<SkillFileRow[]> {
  const rows = await env.DB.prepare(
    "SELECT filename,r2_key,sha256,size_bytes,mime FROM skill_files WHERE asset_id=? AND version=? ORDER BY filename ASC",
  )
    .bind(assetId, version)
    .all<SkillFileRow>();
  return rows.results ?? [];
}

export async function verifySkillFiles(env: Env, assetId: string, version: number, definition: any): Promise<void> {
  const rows = await readSkillFiles(env, assetId, version);
  if (!rows.length) return;
  const assets = definition?.assets ?? {};
  const names = Object.keys(assets).sort();
  if (names.length !== rows.length) throw new ApiError("digest_mismatch", 409, { version, field: "skill_files" });
  for (const row of rows) {
    const meta = assets[row.filename];
    if (!meta || meta.r2_key !== row.r2_key || meta.sha256 !== row.sha256 || Number(meta.size_bytes) !== Number(row.size_bytes)) {
      throw new ApiError("digest_mismatch", 409, { version, filename: row.filename });
    }
  }
}

async function findAsset(env: Env, principal: Principal, type: "prompt" | "skill", idOrName: string) {
  const row = await env.DB.prepare("SELECT * FROM ai_assets WHERE workspace_id=? AND type=? AND (id=? OR name=?)")
    .bind(principal.workspace_id, type, idOrName, idOrName)
    .first<any>();
  if (!row) throw new ApiError("asset_not_found", 404);
  if (principal.kind === "service" && (row.sharing_scope !== "workspace" || !principal.scopes?.includes("asset:resolve"))) {
    throw new ApiError("asset_not_found", 404);
  }
  if (
    principal.kind === "human" &&
    row.sharing_scope === "private" &&
    row.created_by !== principal.id &&
    row.owner_user_id !== principal.id &&
    principal.role !== "admin"
  ) {
    throw new ApiError("asset_not_found", 404);
  }
  return row;
}

async function isRevoked(env: Env, assetId: string, version: number): Promise<boolean> {
  const row = await env.DB.prepare("SELECT version_id FROM ai_asset_version_revocations WHERE asset_id=? AND version=?")
    .bind(assetId, version)
    .first();
  return !!row;
}

async function resolveVersion(env: Env, asset: any, ref: ExportRef) {
  const provided = (ref.version !== undefined ? 1 : 0) + (ref.version_id ? 1 : 0) + (ref.alias ? 1 : 0);
  if (provided !== 1) throw new ApiError("validation_error", 422, { field: "version|version_id|alias" });
  let row: any = null;
  if (ref.alias) {
    if (!["staging", "production"].includes(ref.alias)) throw new ApiError("alias_not_found", 404);
    const alias = await env.DB.prepare("SELECT version FROM ai_asset_aliases WHERE asset_id=? AND alias=?")
      .bind(asset.id, ref.alias)
      .first<{ version: number }>();
    if (!alias) throw new ApiError("alias_not_found", 404);
    row = await env.DB.prepare("SELECT * FROM ai_asset_versions WHERE asset_id=? AND version=?").bind(asset.id, alias.version).first<any>();
  } else if (ref.version_id) {
    row = await env.DB.prepare("SELECT * FROM ai_asset_versions WHERE asset_id=? AND version_id=?").bind(asset.id, ref.version_id).first<any>();
  } else {
    const n = Number(ref.version);
    if (!Number.isSafeInteger(n) || n < 1) throw new ApiError("validation_error", 422, { field: "version" });
    row = await env.DB.prepare("SELECT * FROM ai_asset_versions WHERE asset_id=? AND version=?").bind(asset.id, n).first<any>();
  }
  if (!row) throw new ApiError("version_not_found", 404);
  return row;
}

export async function exportVersion(env: Env, principal: Principal, type: "prompt" | "skill", idOrName: string, ref: ExportRef) {
  const asset = await findAsset(env, principal, type, idOrName);
  const version = await resolveVersion(env, asset, ref);
  if (await isRevoked(env, asset.id, version.version)) throw new ApiError("version_revoked", 410, { version: version.version });
  const computed = await contentDigest(String(version.definition_json));
  if (!version.content_digest || version.content_digest !== computed) {
    throw new ApiError("digest_mismatch", 409, { version: version.version });
  }
  const stored = parse<any>(version.definition_json, {});
  if (type === "skill") await verifySkillFiles(env, asset.id, version.version, stored);
  const definition = type === "skill" ? await hydrateSkill(env, stored) : stored;
  const tableFiles = type === "skill" ? await readSkillFiles(env, asset.id, version.version) : [];
  const files = tableFiles.length
    ? tableFiles.map((f) => ({ filename: f.filename, sha256: f.sha256, size_bytes: Number(f.size_bytes), r2_key: f.r2_key, mime: f.mime }))
    : Object.entries(stored.assets ?? {}).map(([filename, meta0]) => {
        const meta = meta0 as any;
        return {
          filename,
          sha256: meta.sha256,
          size_bytes: Number(meta.size_bytes),
          r2_key: meta.r2_key,
          mime: filename.endsWith(".json") ? "application/json" : "text/plain",
        };
      });
  return {
    stable_id: asset.id,
    type: asset.type,
    name: asset.name,
    title: asset.title,
    description: asset.description ?? "",
    sharing_scope: asset.sharing_scope,
    tags: parse<string[]>(asset.tags_json, []),
    version: version.version,
    version_id: version.version_id,
    content_digest: version.content_digest,
    definition_hash: version.definition_hash,
    notes: version.notes ?? "",
    definition,
    files,
  };
}

export async function importVersion(env: Env, principal: Principal, type: "prompt" | "skill", payload: any) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ApiError("validation_error", 422);
  if (payload.type !== undefined && payload.type !== type) throw new ApiError("validation_error", 422, { field: "type" });
  if (
    typeof payload.name !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(payload.name) ||
    payload.name.length < 3 ||
    payload.name.length > 80 ||
    typeof payload.title !== "string" ||
    !payload.title.trim() ||
    !["private", "workspace"].includes(payload.sharing_scope)
  ) {
    throw new ApiError("validation_error", 422);
  }
  validateDefinition(type, payload.definition);
  const definition = type === "skill" ? await normalizeSkill(env, payload.definition) : payload.definition;
  const raw = canonical(definition);
  const hash = await sha256(raw);
  const digest = "sha256:" + hash;
  if (payload.content_digest !== undefined && payload.content_digest !== digest) {
    throw new ApiError("digest_mismatch", 422, { expected: digest });
  }
  if (payload.definition_hash !== undefined && payload.definition_hash !== hash) {
    throw new ApiError("digest_mismatch", 422, { expected: digest });
  }

  const existing = await env.DB.prepare("SELECT * FROM ai_assets WHERE workspace_id=? AND type=? AND name=?")
    .bind(principal.workspace_id, type, payload.name)
    .first<any>();

  const skillFileStatements = (assetId: string, version: number) => {
    const statements: StoreStatement[] = [];
    if (type !== "skill") return statements;
    for (const [name, f0] of Object.entries((definition as any).assets ?? {})) {
      const f = f0 as any;
      statements.push(
        env.DB.prepare("INSERT INTO skill_files(asset_id,version,filename,r2_key,sha256,size_bytes,mime) VALUES(?,?,?,?,?,?,?)").bind(
          assetId,
          version,
          name,
          f.r2_key,
          f.sha256,
          f.size_bytes,
          name.endsWith(".json") ? "application/json" : "text/plain",
        ),
      );
    }
    return statements;
  };

  if (!existing) {
    const id = uid();
    const versionId = uid();
    const sql = [
      env.DB.prepare(
        "INSERT INTO ai_assets(id,workspace_id,type,name,title,description,owner_user_id,sharing_scope,tags_json,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)",
      ).bind(
        id,
        principal.workspace_id,
        type,
        payload.name,
        payload.title,
        String(payload.description ?? ""),
        principal.id,
        payload.sharing_scope,
        json(Array.isArray(payload.tags) ? payload.tags : []),
        principal.id,
      ),
      env.DB.prepare(
        "INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,notes,created_by,version_id,content_digest) VALUES(?,?,?,?,?,?,?,?,?)",
      ).bind(versionId, id, 1, raw, hash, String(payload.notes ?? ""), principal.id, versionId, digest),
      aud(env.DB, principal, "asset.created", id, 1, null, { name: payload.name, imported: true }),
      ...skillFileStatements(id, 1),
    ];
    try {
      await env.DB.batch(sql);
    } catch (e) {
      dbError(e);
    }
    return {
      status: 201,
      body: {
        id,
        stable_id: id,
        name: payload.name,
        type,
        version: 1,
        version_id: versionId,
        content_digest: digest,
        definition_hash: hash,
        deduplicated: false,
        is_latest: true,
      },
    };
  }

  const dupe = await env.DB.prepare("SELECT version,version_id,content_digest,definition_hash FROM ai_asset_versions WHERE asset_id=? AND definition_hash=?")
    .bind(existing.id, hash)
    .first<any>();
  if (dupe) {
    const latest = await env.DB.prepare("SELECT version_id FROM ai_asset_latest WHERE asset_id=?").bind(existing.id).first<any>();
    return {
      status: 200,
      body: {
        stable_id: existing.id,
        name: existing.name,
        type: existing.type,
        version: dupe.version,
        version_id: dupe.version_id,
        content_digest: dupe.content_digest,
        definition_hash: dupe.definition_hash,
        deduplicated: true,
        is_latest: !!latest && latest.version_id === dupe.version_id,
      },
    };
  }

  const expected = payload.expected_latest_version === undefined ? existing.latest_version : payload.expected_latest_version;
  if (!Number.isInteger(expected) || expected !== existing.latest_version) throw new ApiError("version_conflict", 409);
  const n = existing.latest_version + 1;
  const guard = uid();
  const versionId = uid();
  const sql = [
    env.DB.prepare("INSERT INTO version_write_guards(id,asset_id,expected_latest_version) VALUES(?,?,?)").bind(guard, existing.id, existing.latest_version),
    env.DB.prepare("UPDATE ai_assets SET latest_version=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND latest_version=?").bind(n, existing.id, existing.latest_version),
    env.DB.prepare(
      "INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,notes,created_by,version_id,content_digest) VALUES(?,?,?,?,?,?,?,?,?)",
    ).bind(versionId, existing.id, n, raw, hash, String(payload.notes ?? ""), principal.id, versionId, digest),
    env.DB.prepare("DELETE FROM version_write_guards WHERE id=?").bind(guard),
    ...skillFileStatements(existing.id, n),
  ];
  try {
    await env.DB.batch(sql);
  } catch (e) {
    dbError(e);
  }
  return {
    status: 201,
    body: {
      stable_id: existing.id,
      name: existing.name,
      type: existing.type,
      version: n,
      version_id: versionId,
      content_digest: digest,
      definition_hash: hash,
      deduplicated: false,
      is_latest: true,
    },
  };
}
