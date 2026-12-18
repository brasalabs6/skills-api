import { jwtVerify } from "jose";
import type { Env } from "../../types.ts";
import type { IdentityProvider } from "./types.ts";
import { clockToleranceSeconds } from "./verify.ts";

export const localProvider: IdentityProvider = {
  name: "local",
  async verify(token, env: Env) {
    const secret = env.SELFHOSTED_JWT_SECRET;
    if (!secret) return null;
    const issuer = env.SELFHOSTED_JWT_ISSUER || "skills-api-selfhosted";
    const audience = env.SELFHOSTED_JWT_AUDIENCE || "skills-api";
    try {
      const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
        issuer,
        audience,
        algorithms: ["HS256"],
        clockTolerance: clockToleranceSeconds(env.SELFHOSTED_JWT_CLOCK_TOLERANCE_SECONDS),
        requiredClaims: ["exp", "sub", "email"],
      });
      const subject = typeof payload.sub === "string" ? payload.sub : "";
      const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
      if (!subject || !email) return null;
      return { issuer, subject, email, claims: payload as Record<string, unknown> };
    } catch {
      return null;
    }
  },
};
