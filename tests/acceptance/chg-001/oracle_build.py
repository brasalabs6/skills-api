#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-002: vite build is green on the consolidated base.

Checks the build configuration statically (fast, deterministic). When
BRASA_ORACLE_RUN_BUILD=1 it also runs `npx vite build` and requires exit 0 and dist/.
"""
import json
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])


def fail(message: str) -> None:
    print(f"FAIL oracle_build: {message}")
    sys.exit(1)


def main() -> None:
    pkg_path = ROOT / "package.json"
    if not pkg_path.is_file():
        fail("package.json missing")
    pkg = json.loads(pkg_path.read_text())
    scripts = pkg.get("scripts") or {}
    if scripts.get("build") != "vite build":
        fail(f'scripts.build must be "vite build", found {scripts.get("build")!r}')

    plugin = (pkg.get("devDependencies") or {}).get("@cloudflare/vite-plugin")
    if not plugin:
        fail("@cloudflare/vite-plugin missing from devDependencies")
    if not re.fullmatch(r"\d+\.\d+\.\d+", str(plugin)):
        fail(f"@cloudflare/vite-plugin must be an exact version, found {plugin!r}")
    major = int(str(plugin).split(".")[0])
    if major >= 2:
        fail(
            f"@cloudflare/vite-plugin {plugin} requires cloudflare.config.ts and breaks vite build "
            "on this repo; pin a 1.x release"
        )

    vite_config = ROOT / "vite.config.ts"
    if not vite_config.is_file():
        fail("vite.config.ts missing")
    config_text = vite_config.read_text()
    if "@cloudflare/vite-plugin" not in config_text or "cloudflare(" not in config_text:
        fail("vite.config.ts does not wire the Cloudflare plugin")

    if os.environ.get("BRASA_ORACLE_RUN_BUILD") == "1":
        proc = subprocess.run(
            ["npx", "vite", "build"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=600,
        )
        if proc.returncode != 0:
            fail(f"npx vite build exited {proc.returncode}: {(proc.stdout + proc.stderr)[-2000:]}")
        if not (ROOT / "dist").is_dir():
            fail("npx vite build exited 0 but dist/ was not produced")

    print("PASS oracle_build: vite build config is compatible and pinned")


if __name__ == "__main__":
    main()
