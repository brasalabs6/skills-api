#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-007/013: canonical npm scripts, helper files and baseline evidence."""
import json
import os
import pathlib
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
REQUIRED_SCRIPTS = [
    "dev",
    "build",
    "typecheck",
    "test",
    "test:watch",
    "test:negative",
    "test:e2e",
    "verify",
    "migrate",
    "start",
    "healthcheck",
    "db:migrate:local",
    "db:migrate:remote",
    "deploy",
]
VERIFY_SNIPPETS = [
    "npm run typecheck",
    "npm test",
    "npm run build",
    "python3 tests/sqlite_schema_smoke.py",
    "npx wrangler d1 migrations apply DB --local",
]
REQUIRED_FILES = [
    "scripts/healthcheck.mjs",
    "scripts/migrate-selfhosted.ts",
    "tests/negative.test.ts",
    "tests/acceptance/chg-001/README.md",
    "tests/acceptance/chg-001/evidence/red-baseline.txt",
    "tests/acceptance/chg-001/evidence/green-candidate.txt",
]
NEGATIVE_TOKENS = [
    "authentication_required",
    "digest_mismatch",
    "version_revoked",
    "idempotency_conflict",
    "404",
    "issuer",
    "audience",
]
BASELINE_SHA = "a519ae9cc62fa8e1366ffcf6cc9f1e47b46936e8"
R05_SHA = "26e424b3340f85b48c3c745d700e25d6b0b8ee64"


def fail(message: str) -> None:
    print(f"FAIL oracle_scripts: {message}")
    sys.exit(1)


def main() -> None:
    pkg_path = ROOT / "package.json"
    if not pkg_path.is_file():
        fail("package.json missing")
    scripts = json.loads(pkg_path.read_text()).get("scripts") or {}
    for name in REQUIRED_SCRIPTS:
        if name not in scripts:
            fail(f"package.json missing script: {name}")
    verify = scripts.get("verify", "")
    for snippet in VERIFY_SNIPPETS:
        if snippet not in verify:
            fail(f"scripts.verify missing snippet: {snippet!r}")
    if scripts.get("test:negative") != "vitest run tests/negative.test.ts":
        fail(f"unexpected test:negative script: {scripts.get('test:negative')!r}")
    if scripts.get("test:e2e") != "vitest run tests/r05-skills-e2e.test.ts":
        fail(f"unexpected test:e2e script: {scripts.get('test:e2e')!r}")
    if scripts.get("migrate") != "node scripts/migrate-selfhosted.ts":
        fail(f"unexpected migrate script: {scripts.get('migrate')!r}")
    if scripts.get("start") != "node apps/selfhosted/main.ts":
        fail(f"unexpected start script: {scripts.get('start')!r}")
    if scripts.get("healthcheck") != "node scripts/healthcheck.mjs":
        fail(f"unexpected healthcheck script: {scripts.get('healthcheck')!r}")

    for rel in REQUIRED_FILES:
        if not (ROOT / rel).is_file():
            fail(f"required file missing: {rel}")

    negative = (ROOT / "tests/negative.test.ts").read_text()
    for token in NEGATIVE_TOKENS:
        if token not in negative:
            fail(f"tests/negative.test.ts missing scenario token: {token}")

    readme = (ROOT / "tests/acceptance/chg-001/README.md").read_text()
    for sha in (BASELINE_SHA, R05_SHA):
        if sha not in readme:
            fail(f"tests/acceptance/chg-001/README.md missing SHA {sha}")

    print("PASS oracle_scripts: canonical scripts, helper files, negative suite and baseline evidence present")


if __name__ == "__main__":
    main()
