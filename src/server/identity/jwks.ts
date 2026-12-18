import type { JWK } from "jose";

const RATE_WINDOW_MS = 60_000;

type CacheEntry = { keys: JWK[]; fetchedAt: number };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<JWK[]>>();
const refreshBudget = new Map<string, { windowStart: number; count: number }>();

export async function fetchJwks(url: string): Promise<JWK[]> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`jwks_fetch_failed:${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  const keys = Array.isArray(body?.keys) ? (body.keys as JWK[]).filter((k) => k && typeof k === "object") : [];
  if (!keys.length) throw new Error("jwks_empty");
  return keys;
}

export async function getJwks(cacheKey: string, url: string, ttlSeconds: number, forceRefresh = false): Promise<JWK[]> {
  const now = Date.now();
  const entry = cache.get(cacheKey);
  if (!forceRefresh && entry && now - entry.fetchedAt < ttlSeconds * 1000) return entry.keys;
  const pending = inflight.get(cacheKey);
  if (pending) return pending;
  const task = fetchJwks(url)
    .then((keys) => {
      cache.set(cacheKey, { keys, fetchedAt: Date.now() });
      return keys;
    })
    .finally(() => {
      inflight.delete(cacheKey);
    });
  inflight.set(cacheKey, task);
  return task;
}

export function consumeJwksRefreshBudget(key: string, limitPerMinute: number): boolean {
  if (!Number.isFinite(limitPerMinute) || limitPerMinute < 1) return false;
  const now = Date.now();
  const entry = refreshBudget.get(key);
  if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
    refreshBudget.set(key, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= limitPerMinute) return false;
  entry.count += 1;
  return true;
}

export function selectJwks(keys: JWK[], kid: string | undefined, alg: string): JWK[] {
  return keys.filter((k) => {
    if (kid !== undefined && k.kid !== kid) return false;
    if (k.use !== undefined && k.use !== "sig") return false;
    if (k.alg !== undefined && k.alg !== alg) return false;
    if (alg === "RS256" || alg === "PS256") return k.kty === "RSA";
    if (alg === "ES256") return k.kty === "EC";
    return false;
  });
}
