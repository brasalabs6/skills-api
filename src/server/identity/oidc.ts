import type { Env } from "../../types.ts";
import type { IdentityProvider } from "./types.ts";
import { clockToleranceSeconds, jwksRateLimitPerMinute, jwksTtlSeconds, verifyJwt } from "./verify.ts";

const DISCOVERY_PATH = "/.well-known/openid-configuration";
const discoveryCache = new Map<string, { url: string; fetchedAt: number }>();

async function resolveJwksUrl(issuer: string, explicit: string | undefined, ttlSeconds: number): Promise<string> {
  const configured = (explicit ?? "").trim();
  if (configured) return configured;
  const cached = discoveryCache.get(issuer);
  if (cached && Date.now() - cached.fetchedAt < ttlSeconds * 1000) return cached.url;
  const res = await fetch(issuer + DISCOVERY_PATH, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`oidc_discovery_failed:${res.status}`);
  const doc = (await res.json()) as { jwks_uri?: unknown };
  if (typeof doc?.jwks_uri !== "string" || !doc.jwks_uri) throw new Error("oidc_discovery_missing_jwks_uri");
  discoveryCache.set(issuer, { url: doc.jwks_uri, fetchedAt: Date.now() });
  return doc.jwks_uri;
}

export const oidcProvider: IdentityProvider = {
  name: "oidc",
  async verify(token, env: Env) {
    const issuer = (env.OIDC_ISSUER ?? "").trim().replace(/\/$/, "");
    const audience = (env.OIDC_AUDIENCE ?? "").trim();
    if (!issuer || !audience) return null;
    const ttlSeconds = jwksTtlSeconds(env.OIDC_JWKS_TTL_SECONDS);
    let jwksUrl: string;
    try {
      jwksUrl = await resolveJwksUrl(issuer, env.OIDC_JWKS_URL, ttlSeconds);
    } catch {
      return null;
    }
    return verifyJwt(token, {
      issuer,
      audience,
      clockToleranceSeconds: clockToleranceSeconds(env.OIDC_CLOCK_TOLERANCE_SECONDS),
      jwks: {
        cacheKey: `oidc:${issuer}:${jwksUrl}`,
        url: jwksUrl,
        ttlSeconds,
        rateLimitKey: `oidc:${issuer}`,
        rateLimitPerMinute: jwksRateLimitPerMinute(env.OIDC_JWKS_RATE_LIMIT),
      },
    });
  },
};
