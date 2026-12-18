#!/usr/bin/env python3
"""CHG-002 identity oracle: pluggable IdentityProvider port and adapters.

Static checks against the repository root (BRASA_ORACLE_ROOT override) plus a
behavioral probe that boots the real self-hosted Node entrypoint with a local
JWKS server and a real SQLite database:

  1. Port `IdentityProvider` exists in src/server/identity/types.ts with
     `verify(token, env)` returning `(issuer, subject, email, claims)`.
  2. Generic OIDC adapter: discovery or explicit OIDC_JWKS_URL, JWKS TTL default
     300s (OIDC_JWKS_TTL_SECONDS), per-issuer rate-limit for unknown kid,
     clockTolerance default 30s capped at 60s, `exp` required, `iss`/`aud`
     validated, RS256/ES256/PS256 only (no none/HS*), `sub` and `email` required.
  3. Cloudflare Access adapter: /cdn-cgi/access/certs with ACCESS_TEAM_DOMAIN
     and ACCESS_AUD.
  4. Local HS256 adapter: SELFHOSTED_JWT_SECRET/ISSUER/AUDIENCE requiring `exp`.
  5. auth.ts iterates the configured providers and locks the dev bypass to
     APP_ENV=local + localhost + non-empty key + PROFILE != cloudflare.
  6. Behavioral: expired/wrong issuer/wrong audience/missing exp/missing sub/
     alg:none/forged HS256 -> 401; 10s skew -> 200; 120s skew -> 401; unknown
     kid burst -> 401 with JWKS fetches bounded by the rate limit; dev bypass
     inactive in production and active only on localhost in local env.
  7. ADR-0002 and tests/identity.test.ts present (no mocks on the real path).
"""
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
HERE = pathlib.Path(__file__).resolve().parent
PROBE = HERE.parent / "helpers" / "probe.mjs"

failures: list[str] = []


def check(condition: bool, message: str) -> None:
    if not condition:
        failures.append(message)


def read(rel: str) -> str:
    path = ROOT / rel
    if not path.is_file():
        failures.append(f"missing file: {rel}")
        return ""
    return path.read_text(encoding="utf-8")


def main() -> int:
    types_ts = read("src/server/identity/types.ts")
    oidc_ts = read("src/server/identity/oidc.ts")
    access_ts = read("src/server/identity/access.ts")
    local_ts = read("src/server/identity/local.ts")
    verify_ts = read("src/server/identity/verify.ts")
    jwks_ts = read("src/server/identity/jwks.ts")
    auth_ts = read("src/server/auth.ts")

    if types_ts:
        check("IdentityProvider" in types_ts, "identity/types.ts missing IdentityProvider port")
        check(re.search(r"verify\s*\(\s*token\s*:\s*string\s*,\s*env\s*:\s*Env\s*\)", types_ts) is not None,
              "IdentityProvider.verify(token, env) signature missing")
        for token in ("issuer", "subject", "email", "claims"):
            check(token in types_ts, f"identity/types.ts missing canonical identity field: {token}")
        check("identitySubjectKey" in types_ts, "identity/types.ts missing canonical (issuer, subject) key mapping")

    if oidc_ts:
        for token in ("OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JWKS_URL", "OIDC_JWKS_TTL_SECONDS",
                      "OIDC_CLOCK_TOLERANCE_SECONDS", "OIDC_JWKS_RATE_LIMIT"):
            check(token in oidc_ts, f"identity/oidc.ts missing env token: {token}")
        check("/.well-known/openid-configuration" in oidc_ts, "identity/oidc.ts missing OIDC discovery path")
        check("jwks_uri" in oidc_ts, "identity/oidc.ts does not resolve jwks_uri from discovery")
        check("rateLimitPerMinute" in oidc_ts, "identity/oidc.ts does not wire per-issuer JWKS rate limit")

    if verify_ts:
        check("DEFAULT_JWKS_TTL_SECONDS = 300" in verify_ts, "verify.ts JWKS TTL default must be 300s")
        check("DEFAULT_CLOCK_TOLERANCE_SECONDS = 30" in verify_ts, "verify.ts clock tolerance default must be 30s")
        check("MAX_CLOCK_TOLERANCE_SECONDS = 60" in verify_ts, "verify.ts clock tolerance must be capped at 60s")
        check("DEFAULT_JWKS_RATE_LIMIT_PER_MINUTE = 10" in verify_ts, "verify.ts JWKS rate limit default must be 10/min")
        check('"RS256"' in verify_ts and '"ES256"' in verify_ts and '"PS256"' in verify_ts,
              "verify.ts allowed algorithms must be RS256/ES256/PS256")
        alg_match = re.search(r"ALLOWED_ALGORITHMS\s*=\s*\[([^\]]*)\]", verify_ts)
        alg_block = alg_match.group(1) if alg_match else ""
        check('"none"' not in alg_block, "verify.ts must not allow alg none")
        check('"HS256"' not in alg_block and '"HS384"' not in alg_block and '"HS512"' not in alg_block,
              "verify.ts must not allow HS* for OIDC/Access")
        check('requiredClaims: ["exp", "sub", "email"]' in verify_ts,
              "verify.ts must require exp, sub and email claims")
        check("consumeJwksRefreshBudget" in verify_ts, "verify.ts does not enforce JWKS refresh rate limit")
        check("issuer: opts.issuer" in verify_ts and "audience: opts.audience" in verify_ts,
              "verify.ts does not validate iss and aud")

    if jwks_ts:
        check("RATE_WINDOW_MS = 60_000" in jwks_ts, "jwks.ts rate-limit window must be 60s")
        check("fetchedAt" in jwks_ts and "ttlSeconds" in jwks_ts, "jwks.ts missing TTL cache")
        check("consumeJwksRefreshBudget" in jwks_ts, "jwks.ts missing refresh budget")

    if access_ts:
        for token in ("ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "/cdn-cgi/access/certs"):
            check(token in access_ts, f"identity/access.ts missing token: {token}")

    if local_ts:
        for token in ("SELFHOSTED_JWT_SECRET", "SELFHOSTED_JWT_ISSUER", "SELFHOSTED_JWT_AUDIENCE",
                      '"HS256"', 'requiredClaims: ["exp", "sub", "email"]'):
            check(token in local_ts, f"identity/local.ts missing token: {token}")

    if auth_ts:
        check("oidcProvider" in auth_ts and "accessProvider" in auth_ts and "localProvider" in auth_ts,
              "auth.ts does not iterate OIDC -> Access -> local providers")
        check("for (const provider of providers)" in auth_ts, "auth.ts does not loop over configured providers")
        check('c.env.APP_ENV === "local"' in auth_ts, "auth.ts dev bypass must require APP_ENV === local")
        check('c.env.PROFILE !== "cloudflare"' in auth_ts, "auth.ts dev bypass must exclude the cloudflare profile")
        check('hostname === "localhost"' in auth_ts, "auth.ts dev bypass must require localhost hostname")
        check("secureCompare" in auth_ts, "auth.ts dev bypass must compare the key in constant time")
        check("identitySubjectKey" in auth_ts, "auth.ts does not use canonical (issuer, subject) key")
        check("x-workspace-id" in auth_ts, "auth.ts does not scope x-workspace-id to own memberships")

    adr = read("docs/adr/ADR-0002-identidade-oidc-plugavel.md")
    if adr:
        for token in ("IdentityProvider", "issuer", "subject", "OIDC", "exp", "JWKS", "Access", "HS256"):
            check(token in adr, f"ADR-0002 missing token: {token}")

    test_ts = read("tests/identity.test.ts")
    if test_ts:
        for token in ("OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JWKS_URL", "x-local-dev-key", "ACCESS_TEAM_DOMAIN",
                      "ACCESS_AUD", "identity_not_provisioned", "x-workspace-id", "asset:resolve",
                      "execution:report"):
            check(token in test_ts, f"tests/identity.test.ts missing scenario token: {token}")
        check("vi.mock" not in test_ts and "mockImplementation" not in test_ts,
              "tests/identity.test.ts must not mock the real path")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "identity"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=180,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(identity) exited {proc.returncode}")

    if failures:
        print(f"FAIL identity_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS identity_oracle: IdentityProvider port, OIDC/Access/local adapters, exp enforcement, JWKS TTL + kid rate-limit and dev bypass lockdown verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
