import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import type { JWK } from "jose";
import { consumeJwksRefreshBudget, getJwks, selectJwks } from "./jwks.ts";

export const ALLOWED_ALGORITHMS = ["RS256", "ES256", "PS256"] as const;

export const DEFAULT_JWKS_TTL_SECONDS = 300;
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;
export const MAX_CLOCK_TOLERANCE_SECONDS = 60;
export const DEFAULT_JWKS_RATE_LIMIT_PER_MINUTE = 10;

export type VerifiedClaims = {
  issuer: string;
  subject: string;
  email: string;
  claims: Record<string, unknown>;
};

export type JwksConfig = {
  cacheKey: string;
  url: string;
  ttlSeconds: number;
  rateLimitKey: string;
  rateLimitPerMinute: number;
};

export type JwtVerifyOptions = {
  issuer: string;
  audience: string;
  clockToleranceSeconds: number;
  jwks: JwksConfig;
};

function parseNumber(raw: string | number | undefined): number {
  if (typeof raw === "number") return raw;
  if (raw === undefined || raw === null || String(raw).trim() === "") return NaN;
  return Number(raw);
}

export function jwksTtlSeconds(raw: string | number | undefined): number {
  const parsed = parseNumber(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_JWKS_TTL_SECONDS;
  return Math.min(parsed, 3600);
}

export function clockToleranceSeconds(raw: string | number | undefined): number {
  const parsed = parseNumber(raw);
  const value = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CLOCK_TOLERANCE_SECONDS;
  return Math.min(value, MAX_CLOCK_TOLERANCE_SECONDS);
}

export function jwksRateLimitPerMinute(raw: string | number | undefined): number {
  const parsed = parseNumber(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_JWKS_RATE_LIMIT_PER_MINUTE;
  return Math.floor(parsed);
}

export async function verifyJwt(token: string, opts: JwtVerifyOptions): Promise<VerifiedClaims | null> {
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = decodeProtectedHeader(token) as { alg?: unknown; kid?: unknown };
  } catch {
    return null;
  }
  const alg = typeof header.alg === "string" ? header.alg : "";
  if (!(ALLOWED_ALGORITHMS as readonly string[]).includes(alg)) return null;
  const kid = typeof header.kid === "string" && header.kid ? header.kid : undefined;

  let keys: JWK[];
  try {
    keys = await getJwks(opts.jwks.cacheKey, opts.jwks.url, opts.jwks.ttlSeconds);
  } catch {
    return null;
  }
  let candidates = selectJwks(keys, kid, alg);
  if (!candidates.length) {
    if (!consumeJwksRefreshBudget(opts.jwks.rateLimitKey, opts.jwks.rateLimitPerMinute)) return null;
    try {
      keys = await getJwks(opts.jwks.cacheKey, opts.jwks.url, opts.jwks.ttlSeconds, true);
    } catch {
      return null;
    }
    candidates = selectJwks(keys, kid, alg);
    if (!candidates.length) return null;
  }

  for (const jwk of candidates) {
    try {
      const key = await importJWK(jwk, alg);
      const { payload } = await jwtVerify(token, key, {
        issuer: opts.issuer,
        audience: opts.audience,
        algorithms: [alg],
        clockTolerance: opts.clockToleranceSeconds,
        requiredClaims: ["exp", "sub", "email"],
      });
      const subject = typeof payload.sub === "string" ? payload.sub : "";
      const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
      if (!subject || !email) return null;
      return { issuer: opts.issuer, subject, email, claims: payload as Record<string, unknown> };
    } catch {
      /* try the next candidate key */
    }
  }
  return null;
}
