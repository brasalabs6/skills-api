#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-012: .env.example documents both profiles with no usable secrets."""
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
REQUIRED_VARS = [
    "SELFHOSTED_JWT_SECRET",
    "SELFHOSTED_JWT_ISSUER",
    "SELFHOSTED_JWT_AUDIENCE",
    "SKILLS_DB_PATH",
    "SKILLS_ASSETS_DIR",
    "PORT",
    "HOST",
    "ACCESS_TEAM_DOMAIN",
    "ACCESS_AUD",
    "WEBHOOK_ENCRYPTION_KEY",
    "BOOTSTRAP_ADMIN_EMAIL",
]
SAFE_VALUES = {
    "",
    "8787",
    "127.0.0.1",
    "data/skills.sqlite",
    "data/assets",
    "skills-api-selfhosted",
    "skills-api",
    "development",
}
LINE_RE = re.compile(r"^\s*#?\s*([A-Z][A-Z0-9_]*)=(.*)$")


def fail(message: str) -> None:
    print(f"FAIL oracle_env: {message}")
    sys.exit(1)


def main() -> None:
    env_path = ROOT / ".env.example"
    if not env_path.is_file():
        fail(".env.example missing")
    text = env_path.read_text()
    seen = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("# ") and "=" not in stripped:
            continue
        match = LINE_RE.match(line)
        if not match:
            continue
        name, value = match.group(1), match.group(2).strip()
        commented = line.lstrip().startswith("#")
        if not commented and value:
            fail(f"{name} is an active assignment with a value; .env.example must not carry usable values")
        if value and value not in SAFE_VALUES and "<" not in value and "example" not in value.lower():
            fail(f"{name} has a non-placeholder value: {value!r}")
        seen[name] = value

    missing = [name for name in REQUIRED_VARS if name not in seen]
    if missing:
        fail("missing variables in .env.example: " + ", ".join(missing))

    print("PASS oracle_env: .env.example lists both profiles' variables without real values")


if __name__ == "__main__":
    main()
