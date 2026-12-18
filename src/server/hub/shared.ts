import type { Env, Principal } from "../../types.ts";
import { ApiError, contentDigest } from "../core.ts";

export type AssetLookup = { type?: "prompt" | "skill"; idOrName?: string; stableId?: string };

export async function findAssetBy(env: Env, principal: Principal, lookup: AssetLookup, archived = false) {
  const row = lookup.stableId
    ? await env.DB.prepare("SELECT * FROM ai_assets WHERE workspace_id=? AND id=?").bind(principal.workspace_id, lookup.stableId).first<any>()
    : await env.DB.prepare("SELECT * FROM ai_assets WHERE workspace_id=? AND type=? AND (id=? OR name=?)")
        .bind(principal.workspace_id, lookup.type, lookup.idOrName, lookup.idOrName)
        .first<any>();
  if (!row || (!archived && row.status !== "active")) throw new ApiError("asset_not_found", 404);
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

export async function getVersion(env: Env, assetId: string, n: number) {
  const v = Number.isSafeInteger(n)
    ? await env.DB.prepare("SELECT * FROM ai_asset_versions WHERE asset_id=? AND version=?").bind(assetId, n).first<any>()
    : null;
  if (!v) throw new ApiError("version_not_found", 404);
  return v;
}

export async function isRevoked(env: Env, assetId: string, version: number): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT version_id FROM ai_asset_version_revocations WHERE asset_id=? AND version=?").bind(assetId, version).first());
}

export async function verifyVersionDigest(v: any) {
  if (!v.content_digest || v.content_digest !== (await contentDigest(String(v.definition_json)))) {
    throw new ApiError("digest_mismatch", 409, { version: v.version });
  }
  return v;
}

export async function versionView(env: Env, v: any) {
  const latest = await env.DB.prepare("SELECT version_id FROM ai_asset_latest WHERE asset_id=?").bind(v.asset_id).first<any>();
  return {
    version: v.version,
    version_id: v.version_id,
    stable_id: v.asset_id,
    content_digest: v.content_digest,
    definition_hash: v.definition_hash,
    notes: v.notes,
    created_at: v.created_at,
    is_latest: !!latest && latest.version_id === v.version_id,
    revoked: await isRevoked(env, v.asset_id, v.version),
  };
}

export function requireHubResolveScope(principal: Principal): void {
  if (principal.kind === "service" && !principal.scopes?.includes("asset:resolve")) {
    throw new ApiError("permission_denied", 403);
  }
}

export function digestHeaders(a: any, v: any): Record<string, string> {
  return {"x-content-digest":v.content_digest,"x-version-id":v.version_id,"x-stable-id":a.id,"x-version":String(v.version)};
}
