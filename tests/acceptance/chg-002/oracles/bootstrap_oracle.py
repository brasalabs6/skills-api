#!/usr/bin/env python3
"""CHG-002 bootstrap oracle: single admin bootstrap and cross-workspace isolation.

Static checks plus a behavioral probe against the real Node entrypoint + SQLite:
  1. bootstrap() accepts only BOOTSTRAP_ADMIN_EMAIL and only while users table is
     empty; any other identity -> 403 identity_not_provisioned.
  2. First admin bootstrap creates exactly one user row with admin role.
  3. Second bootstrap (another subject with the allowed email) -> 403.
  4. Unlisted email -> 403 identity_not_provisioned.
  5. x-workspace-id selects only among the caller's own memberships; a foreign
     workspace id -> 401/404 (no existence leak) and cross-tenant assets -> 404.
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
    if not auth_path.is_file():
        print("FAIL bootstrap_oracle: missing src/server/auth.ts")
        return 1
    auth_ts = auth_path.read_text(encoding="utf-8")

    check("BOOTSTRAP_ADMIN_EMAIL" in auth_ts, "auth.ts does not gate bootstrap on BOOTSTRAP_ADMIN_EMAIL")
    check("SELECT COUNT(*) AS count FROM users" in auth_ts, "auth.ts bootstrap does not check zero users")
    check('identity_not_provisioned' in auth_ts, "auth.ts bootstrap does not return identity_not_provisioned")
    check("rows.results.length" in auth_ts, "auth.ts does not bootstrap only when no membership exists")
    check('c.req.header("x-workspace-id")' in auth_ts, "auth.ts does not read x-workspace-id")
    check("rows.results.find((r) => r.workspace_id === selected)" in auth_ts,
          "auth.ts x-workspace-id must select only among the caller's own memberships")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "bootstrap"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=180,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(bootstrap) exited {proc.returncode}")

    if failures:
        print(f"FAIL bootstrap_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS bootstrap_oracle: single admin bootstrap, unlisted email 403 and cross-workspace isolation verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
