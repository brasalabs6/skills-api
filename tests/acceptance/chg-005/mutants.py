#!/usr/bin/env python3
"""Mutation control for the CHG-005 oracles.

Each mutant re-introduces one real defect into a disposable copy of the
repository under /tmp and requires the matching oracle to FAIL. Exits 0 only
when every mutant is killed (oracle exit != 0).
"""
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ORACLES = HERE / "oracles"
TIMEOUT = 480
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", "dist", "build", "coverage", ".wrangler", "data")


def copy_tree(dest: pathlib.Path) -> None:
    shutil.copytree(ROOT, dest, ignore=COPY_IGNORE)
    src_modules = ROOT / "node_modules"
    if src_modules.is_dir():
        os.symlink(src_modules, dest / "node_modules")


def replace_once(path: pathlib.Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    if old not in text:
        raise RuntimeError(f"mutant anchor not found in {path.relative_to(ROOT)}: {old!r}")
    path.write_text(text.replace(old, new, 1), encoding="utf-8")


def mutate_ui_service_removed(root: pathlib.Path) -> None:
    replace_once(
        root / "apps/selfhosted/main.ts",
        "const uiResponse = isApiRoute || (method !== \"GET\" && method !== \"HEAD\") ? null : await ui.serve(pathname);",
        "const uiResponse = isApiRoute || (method !== \"GET\" && method !== \"HEAD\") ? null : (ui.serve(pathname), null);",
    )


def mutate_hub_resolve_route_removed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/hub/index.ts",
        'r.post("/resolve",',
        'r.post("/resolve-disabled",',
    )


def mutate_digest_headers_removed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/hub/index.ts",
        "  for (const [k, v] of Object.entries(digestHeaders(asset, resolved))) c.header(k, v);\n",
        "  void digestHeaders(asset, resolved);\n",
    )
    replace_once(
        root / "src/server/hub/index.ts",
        'headers: { "content-type": "application/json; charset=utf-8", ...digestHeaders(asset, v) },',
        'headers: { "content-type": "application/json; charset=utf-8", ...{} },',
    )


MUTANTS = [
    ("ui-service-removed", "boot_oracle.py", mutate_ui_service_removed),
    ("hub-resolve-route-removed", "hub_oracle.py", mutate_hub_resolve_route_removed),
    ("hub-digest-headers-removed", "hub_oracle.py", mutate_digest_headers_removed),
]


def run_oracle(oracle: str, root: pathlib.Path) -> int:
    env = os.environ.copy()
    env["BRASA_ORACLE_ROOT"] = str(root)
    try:
        proc = subprocess.run(
            [sys.executable, str(ORACLES / oracle)],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
            timeout=TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        return 124
    output = ((proc.stdout or "") + (proc.stderr or "")).strip()
    if output:
        print(output, flush=True)
    return proc.returncode


def main() -> int:
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-chg005-mutants-"))
    survivors = []
    try:
        for name, oracle, mutate in MUTANTS:
            mutant_root = tmp / name
            copy_tree(mutant_root)
            mutate(mutant_root)
            print(f"--- mutant {name} -> {oracle} must fail", flush=True)
            code = run_oracle(oracle, mutant_root)
            print(f"oracle exit={code}", flush=True)
            if code == 0:
                survivors.append(name)
            else:
                print(f"mutant killed: {name}", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if survivors:
        print("FAIL mutants: survivors = " + ", ".join(survivors), flush=True)
        return 1
    print(f"PASS mutants: {len(MUTANTS)} mutants killed", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
