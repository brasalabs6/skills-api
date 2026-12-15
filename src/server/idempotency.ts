import type { MiddlewareHandler } from "hono";
import type { Vars } from "../types.ts";
import { p } from "./auth.ts";
import { ApiError, canonical, sha256, uid } from "./core.ts";

const MUTATING = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export const idempotency: MiddlewareHandler<Vars> = async (c, next) => {
  const key = c.req.header("idempotency-key");
  if (!key || !MUTATING.has(c.req.method)) return next();
  if (key.length > 200) throw new ApiError("validation_error", 422, { field: "Idempotency-Key" });
  const who = p(c);
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  const rawBody = await c.req.text();
  let parsed: unknown = rawBody;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    /* non-JSON body hashed as text */
  }
  const requestHash = await sha256(canonical(parsed));
  const existing = await c.env.DB.prepare(
    "SELECT request_hash,response_status,response_json FROM idempotency_keys WHERE workspace_id=? AND actor_id=? AND method=? AND path=? AND idem_key=?",
  )
    .bind(who.workspace_id, who.id, method, path, key)
    .first<any>();
  if (existing) {
    if (existing.request_hash !== requestHash) throw new ApiError("idempotency_conflict", 409);
    if (existing.response_status === null) throw new ApiError("idempotency_in_progress", 409);
    c.header("idempotent-replay", "true");
    return c.json(existing.response_json ? JSON.parse(existing.response_json) : null, existing.response_status);
  }
  const id = uid();
  try {
    await c.env.DB.prepare(
      "INSERT INTO idempotency_keys(id,workspace_id,actor_id,method,path,idem_key,request_hash) VALUES(?,?,?,?,?,?,?)",
    )
      .bind(id, who.workspace_id, who.id, method, path, key, requestHash)
      .run();
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed")) throw new ApiError("idempotency_in_progress", 409);
    throw error;
  }
  try {
    await next();
  } catch (error) {
    await c.env.DB.prepare("DELETE FROM idempotency_keys WHERE id=?").bind(id).run();
    throw error;
  }
  const status = c.res.status;
  if (status >= 500) {
    await c.env.DB.prepare("DELETE FROM idempotency_keys WHERE id=?").bind(id).run();
    return;
  }
  const body = await c.res.clone().text();
  await c.env.DB.prepare("UPDATE idempotency_keys SET response_status=?,response_json=? WHERE id=?")
    .bind(status, body, id)
    .run();
};
