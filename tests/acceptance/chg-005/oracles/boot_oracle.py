#!/usr/bin/env python3
"""CHG-005 boot oracle: self-hosted Node entrypoint serves the built UI + API on one host.

Static checks plus a behavioral probe against the real Node entrypoint + SQLite:
  1. apps/selfhosted/main.ts wires a static UI service (SKILLS_UI_DIR, default dist/client).
  2. `/` returns the built UI HTML (200, text/html); `/assets/<file>` returns JS/CSS
     with the right content-type; SPA routes (`/prompts`) fall back to index.html.
  3. `/v1/*` stays JSON (not intercepted by the UI), `/healthz` is 200 and `/readyz`
     is 200 with profile=selfhosted, ui=ok and migrations>=2.
  4. Without a built UI directory the server still boots: `/` returns 503 with
     `ui_not_built`, `/readyz` reports ui=missing (503) and the API stays alive.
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
    entry = ROOT / "apps" / "selfhosted" / "main.ts"
    if not entry.is_file():
        print("FAIL boot_oracle: missing apps/selfhosted/main.ts")
        return 1
    entry_text = entry.read_text(encoding="utf-8")
    check("SKILLS_UI_DIR" in entry_text, "main.ts does not expose SKILLS_UI_DIR")
    check("dist/client" in entry_text, "main.ts does not default the UI dir to dist/client")
    check("ui.serve(" in entry_text, "main.ts does not serve the static UI")
    check('pathname.startsWith("/v1/")' in entry_text, "main.ts does not exclude /v1/* from UI interception")
    check('pathname === "/readyz"' in entry_text, "main.ts does not exclude /readyz from UI interception")
    check("ui_not_built" in (ROOT / "src" / "selfhosted" / "static-ui.ts").read_text(encoding="utf-8")
          if (ROOT / "src" / "selfhosted" / "static-ui.ts").is_file() else False,
          "static UI adapter does not return explicit ui_not_built when the UI is missing")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "boot"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=420,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(boot) exited {proc.returncode}")

    if failures:
        print(f"FAIL boot_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS boot_oracle: self-hosted boot serves UI + API on one host, readyz profile-aware, missing UI fails explicitly")
    return 0


if __name__ == "__main__":
    sys.exit(main())
