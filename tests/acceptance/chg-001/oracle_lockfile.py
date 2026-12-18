#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-001: deterministic lockfile, zero "latest", exact pins.

Exits 0 when the candidate satisfies the requirement, 1 otherwise.
BRASA_ORACLE_ROOT overrides the repository root (used by mutation controls).
"""
import json
import os
import pathlib
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
REQUIRED_PINS = {
    "@cloudflare/vite-plugin": "1.72.3",
    "@cloudflare/workers-types": "5.20261211.1",
    "wrangler": "4.176.0",
}


def fail(message: str) -> None:
    print(f"FAIL oracle_lockfile: {message}")
    sys.exit(1)


def main() -> None:
    pkg_path = ROOT / "package.json"
    if not pkg_path.is_file():
        fail("package.json missing")
    pkg = json.loads(pkg_path.read_text())

    for section in ("dependencies", "devDependencies"):
        deps = pkg.get(section) or {}
        for name, version in deps.items():
            if not isinstance(version, str):
                fail(f"{section}.{name} is not a string")
            if version.strip().lower() == "latest":
                fail(f'{section}.{name} uses "latest"')
            if any(token in version for token in ("^", "~", "*", ">", "<", "||", " ")):
                fail(f"{section}.{name} is not pinned exactly: {version!r}")

    dev = pkg.get("devDependencies") or {}
    for name, expected in REQUIRED_PINS.items():
        actual = dev.get(name)
        if actual != expected:
            fail(f"devDependencies.{name} must be pinned to {expected}, found {actual!r}")

    lock_path = ROOT / "package-lock.json"
    if not lock_path.is_file():
        fail("package-lock.json missing")
    lock = json.loads(lock_path.read_text())
    if int(lock.get("lockfileVersion", 0)) < 2:
        fail("package-lock.json lockfileVersion < 2")
    root_pkg = (lock.get("packages") or {}).get("")
    if not root_pkg:
        fail("package-lock.json has no root package entry")
    for section in ("dependencies", "devDependencies"):
        declared = pkg.get(section) or {}
        locked = root_pkg.get(section) or {}
        if declared != locked:
            missing = sorted(set(declared) - set(locked))
            extra = sorted(set(locked) - set(declared))
            diff = sorted(k for k in set(declared) & set(locked) if declared[k] != locked[k])
            fail(
                f"package-lock.json diverges from package.json ({section}): "
                f"missing={missing} extra={extra} changed={diff}"
            )

    print("PASS oracle_lockfile: exact pins, zero latest, lockfile consistent with package.json")


if __name__ == "__main__":
    main()
