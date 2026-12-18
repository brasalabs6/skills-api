#!/usr/bin/env python3
"""CHG-005 profile oracle: self-hosted boot requires zero Cloudflare dependencies.

Static checks plus a behavioral probe against the real Node entrypoint:
  1. /readyz reports profile=selfhosted, database/storage ok, migrations>=2 and
     ui=ok without any Cloudflare env (Access/OIDC/D1/R2/Queues/AI absent).
  2. The Worker /readyz reports profile=cloudflare and ui=n/a (parity, no UI port
     required in the Cloudflare profile).
  3. UI and API are served on the same hostname/port.
  4. The self-hosted entrypoint never imports Cloudflare-only runtime modules.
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


def main() -> int:
    entry = ROOT / "apps" / "selfhosted" / "main.ts"
    worker = ROOT / "src" / "worker.ts"
    for path in (entry, worker):
        if not path.is_file():
            print(f"FAIL profile_oracle: missing {path.relative_to(ROOT)}")
            return 1
    entry_text = entry.read_text(encoding="utf-8")
    worker_text = worker.read_text(encoding="utf-8")

    check('PROFILE: "selfhosted"' in entry_text, "self-hosted entrypoint does not declare PROFILE selfhosted")
    check("cloudflare:workers" not in entry_text, "self-hosted entrypoint imports cloudflare:workers")
    check(not re.search(r"from\s+[\"']cloudflare:", entry_text), "self-hosted entrypoint imports a cloudflare: module")
    check('checks.ui=profile==="selfhosted"?await c.env.UI.ready(): "n/a"' in worker_text,
          "worker.ts readyz does not report ui per profile (ok/missing selfhosted, n/a cloudflare)")
    check('const profile=c.env.PROFILE??"cloudflare"' in worker_text,
          "worker.ts readyz does not resolve the profile")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "profile"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=420,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(profile) exited {proc.returncode}")

    if failures:
        print(f"FAIL profile_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS profile_oracle: self-hosted boot has zero Cloudflare dependencies and readyz distinguishes profiles")
    return 0


if __name__ == "__main__":
    sys.exit(main())
