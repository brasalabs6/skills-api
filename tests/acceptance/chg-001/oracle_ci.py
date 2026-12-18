#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-003: CI installs with npm ci and runs the full gate."""
import os
import pathlib
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])

REQUIRED_SNIPPETS = [
    "npm ci",
    "npm run typecheck",
    "npm test",
    "npm run test:negative",
    "npm run test:e2e",
    "npm run build",
    "tests/sqlite_schema_smoke.py",
    "wrangler d1 migrations apply DB --local",
    "scripts/brasa_verify.py --change CHG-001 --mode integrated",
    "runs-on: ubuntu-latest",
]


def fail(message: str) -> None:
    print(f"FAIL oracle_ci: {message}")
    sys.exit(1)


def main() -> None:
    ci_path = ROOT / ".github" / "workflows" / "ci.yml"
    if not ci_path.is_file():
        fail(".github/workflows/ci.yml missing")
    text = ci_path.read_text()

    if "npm install" in text:
        fail("ci.yml still contains npm install; CI must use npm ci only")
    for snippet in REQUIRED_SNIPPETS:
        if snippet not in text:
            fail(f"ci.yml missing required step/snippet: {snippet!r}")

    print("PASS oracle_ci: CI uses npm ci and runs the canonical verification steps")


if __name__ == "__main__":
    main()
