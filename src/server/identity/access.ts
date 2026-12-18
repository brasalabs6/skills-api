import type { Env } from "../../types.ts";
import type { IdentityProvider } from "./types.ts";
import { clockToleranceSeconds, jwksRateLimitPerMinute, jwksTtlSeconds, verifyJwt } from "./verify.ts";

const ACCESS_CERTS_PATH = "/cdn-cgi/access/certs";

export const accessProvider: IdentityProvider = {
  name: "access",
  async verify(token, env: Env) {
    const domain = (env.ACCESS_TEAM_DOMAIN ?? "").trim().replace(/\/$/, "");
    const audience = (env.ACCESS_AUD ?? "").trim();
    if (!domain || !audience) return null;
    return verifyJwt(token, {
      issuer: domain,
      audience,
      clockToleranceSeconds: clockToleranceSeconds(undefined),
      jwks: {
        cacheKey: `access:${domain}`,
        url: `${domain}${ACCESS_CERTS_PATH}`,
        ttlSeconds: jwksTtlSeconds(undefined),
        rateLimitKey: `access:${domain}`,
        rateLimitPerMinute: jwksRateLimitPerMinute(undefined),
      },
    });
  },
};
