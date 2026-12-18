#!/usr/bin/env python3
"""CHG-002 service-token oracle: scopes, hashing, expiry and revocation.

Static checks plus a behavioral probe against the real Node entrypoint + SQLite:
  1. Service tokens use the `reg_` prefix and are stored as SHA-256 hashes.
  2. Allowed scopes are exactly `asset:resolve` and `execution:report`; legacy
     scopes (`resolve`, `executions:create`) are rejected with 422.
  3. `asset:resolve` allows resolve; using it on execution report -> 403.
  4. `execution:report` allows reporting; a token without it -> 403.
  5. Expired token -> 401; revoked token -> 401 immediately.
  6. The same auth path works in both profiles (auth.ts is shared by the
     Cloudflare Worker and the self-hosted Node entrypoint).
"""
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
HERE = pathlib.Path(__file__).resolve().parent
PROBE = HERE.parent / "helpers" / "probe.mjs"

failures: list[str] = []


def check(condition: bool, message: str) -> None:
    if not condition:
        failures.append(message)


def main() -> int:
    auth_path = ROOT / "src/server/auth.ts"
    worker_path = ROOT / "src/worker.ts"
    main_path = ROOT / "apps/selfhosted/main.ts"
    for path in (auth_path, worker_path, main_path):
        if not path.is_file():
            print(f"FAIL scope_oracle: missing {path.relative_to(ROOT)}")
            return 1
    auth_ts = auth_path.read_text(encoding="utf-8")
    worker_ts = worker_path.read_text(encoding="utf-8")
    main_ts = main_path.read_text(encoding="utf-8")

    check('authorization?.startsWith("Bearer reg_")' in auth_ts, "auth.ts does not route reg_ tokens to service auth")
    check("sha256(token)" in auth_ts, "auth.ts does not hash service tokens with SHA-256")
    check("t.revoked_at IS NULL" in auth_ts, "auth.ts does not reject revoked service tokens")
    check("datetime(t.expires_at)>CURRENT_TIMESTAMP" in auth_ts, "auth.ts does not reject expired service tokens")
    check("requireScope" in auth_ts, "auth.ts missing requireScope")
    check('const allowed=["asset:resolve","execution:report"]' in worker_ts,
          "worker.ts allowed service-token scopes must be exactly asset:resolve and execution:report")
    check('"reg_"+crypto.randomUUID()' in worker_ts, "worker.ts service tokens must use the reg_ prefix")
    check("UPDATE service_tokens SET revoked_at=CURRENT_TIMESTAMP" in worker_ts,
          "worker.ts does not revoke service tokens")
    check("from \"../../src/worker.ts\"" in main_ts or "from '../../src/worker.ts'" in main_ts,
          "self-hosted entrypoint does not share the same app/auth path as the Worker")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "scope"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=180,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(scope) exited {proc.returncode}")

    if failures:
        print(f"FAIL scope_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS scope_oracle: service tokens hashed, scoped (asset:resolve/execution:report), expiring and revocable in both profiles")
    return 0


if __name__ == "__main__":
    sys.exit(main())
