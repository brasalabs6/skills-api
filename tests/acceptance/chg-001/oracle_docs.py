#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-005/006/007: D-01 revoked, README documents both profiles and commands."""
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
CANONICAL_SCRIPTS = ["verify", "test:negative", "test:e2e", "migrate", "start", "healthcheck"]
REVOCATION_RE = re.compile(r"REVOK|REVOGAD", re.IGNORECASE)
CLOUDFLARE_100_RE = re.compile(r"100%\s*(?:on\s+|na\s+|en\s+)?cloudflare", re.IGNORECASE)
OBLIGATION_FORBIDDEN = [
    "must run 100% on cloudflare",
    "do not introduce postgresql",
]
SKIP_DIRS = {".git", "node_modules", "dist", "build", "coverage", ".wrangler", "data"}


def fail(message: str) -> None:
    print(f"FAIL oracle_docs: {message}")
    sys.exit(1)


def main() -> None:
    agents = ROOT / "AGENTS.md"
    if not agents.is_file():
        fail("AGENTS.md missing")
    agents_text = agents.read_text()
    agents_lower = agents_text.lower()
    for phrase in OBLIGATION_FORBIDDEN:
        if phrase in agents_lower:
            fail(f"AGENTS.md still contains the revoked obligation: {phrase!r}")
    for token in ("D-01", "DP-02", "A03", "PostgreSQL"):
        if token.lower() not in agents_lower:
            fail(f"AGENTS.md missing required token: {token}")
    if not REVOCATION_RE.search(agents_text):
        fail("AGENTS.md does not declare D-01 as REVOKED/REVOGADA")

    arch = ROOT / "docs" / "02-architecture.md"
    decisions = ROOT / "docs" / "12-decisions-risks.md"
    for path in (arch, decisions):
        if not path.is_file():
            fail(f"{path.relative_to(ROOT)} missing")
        text = path.read_text()
        if not REVOCATION_RE.search(text):
            fail(f"{path.relative_to(ROOT)} does not record D-01 as REVOKED/REVOGADA")
        if "DP-02" not in text:
            fail(f"{path.relative_to(ROOT)} does not cite DP-02")
    decisions_text = decisions.read_text()
    for change in ("CHG-002", "CHG-003", "CHG-004"):
        if change not in decisions_text:
            fail(f"docs/12-decisions-risks.md does not map debt to {change}")

    adr = ROOT / "docs" / "adr" / "ADR-0001-paridade-cloudflare-selfhosted.md"
    if not adr.is_file():
        fail("docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md missing")
    adr_text = adr.read_text()
    for token in ("ACEITA", "DP-02", "Ramo 14", "CHG-004"):
        if token not in adr_text:
            fail(f"ADR-0001 missing required token: {token}")

    readme = ROOT / "README.md"
    if not readme.is_file():
        fail("README.md missing")
    readme_text = readme.read_text()
    for token in ("npm ci", "npm run start", "/healthz", "/readyz", "SELFHOSTED_JWT_SECRET"):
        if token not in readme_text:
            fail(f"README.md missing required token: {token}")
    if "self-hosted" not in readme_text.lower():
        fail("README.md does not document the self-hosted profile")
    if "no cloudflare account" not in readme_text.lower() and "sem conta cloudflare" not in readme_text.lower():
        fail("README.md does not state that self-hosted boots without a Cloudflare account")
    for line in readme_text.splitlines():
        if re.search(r"\bnpm install\b", line):
            fail(f"README.md still instructs npm install: {line.strip()!r}")

    pkg_path = ROOT / "package.json"
    if not pkg_path.is_file():
        fail("package.json missing")
    scripts = json.loads(pkg_path.read_text()).get("scripts") or {}
    for name in CANONICAL_SCRIPTS:
        if f"npm run {name}" not in readme_text:
            fail(f"README.md does not document canonical command: npm run {name}")
    for match in re.findall(r"npm run ([A-Za-z0-9:_-]+)", readme_text):
        if match not in scripts:
            fail(f"README.md cites npm run {match} but package.json has no such script")

    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for filename in filenames:
            if not filename.endswith(".md"):
                continue
            path = pathlib.Path(dirpath) / filename
            rel = str(path.relative_to(ROOT))
            if rel == "README-R05.md" or rel.startswith("tests/acceptance/"):
                continue
            for lineno, line in enumerate(path.read_text(errors="ignore").splitlines(), start=1):
                lower = line.lower()
                for phrase in OBLIGATION_FORBIDDEN:
                    if phrase in lower:
                        fail(f"{rel}:{lineno} still states revoked obligation {phrase!r}")
                if CLOUDFLARE_100_RE.search(line) and not REVOCATION_RE.search(line):
                    fail(f"{rel}:{lineno} declares 100% Cloudflare without revocation context: {line.strip()!r}")

    print("PASS oracle_docs: D-01 revoked in canonical docs, ADR-0001 present, README covers both profiles and commands")


if __name__ == "__main__":
    main()
