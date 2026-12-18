#!/usr/bin/env python3
"""Single verification runner for brasalabs6/skills-api CHG-001.

Usage:
  python3 scripts/brasa_verify.py --change CHG-001 --mode oracle-selftest
  python3 scripts/brasa_verify.py --change CHG-001 --mode candidate
  python3 scripts/brasa_verify.py --change CHG-001 --mode integrated

Every subprocess is executed with an argv list (never shell=True), a 900s
timeout and faithful exit-code propagation. No step is skipped silently.
"""
import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
ORACLE_DIR = ROOT / "tests" / "acceptance" / "chg-001"
TIMEOUT = 900
PLACEHOLDER_UUID = "00000000-0000-0000-0000-000000000000"
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", "dist", "build", "coverage", ".wrangler", "data")

ORACLES = [
    "oracle_lockfile.py",
    "oracle_build.py",
    "oracle_ci.py",
    "oracle_wrangler.py",
    "oracle_env.py",
    "oracle_docs.py",
    "oracle_scripts.py",
]


class StepFailure(Exception):
    pass


def run(argv, cwd=ROOT, env=None, timeout=TIMEOUT):
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    print(f"$ {' '.join(argv)} (cwd={cwd})", flush=True)
    try:
        proc = subprocess.run(
            argv,
            cwd=str(cwd),
            env=full_env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        print(f"TIMEOUT after {timeout}s: {' '.join(argv)}", flush=True)
        return 124, ""
    output = (proc.stdout or "") + (proc.stderr or "")
    print(output.rstrip(), flush=True)
    print(f"exit={proc.returncode}", flush=True)
    return proc.returncode, output


def require_zero(argv, cwd=ROOT, env=None, timeout=TIMEOUT):
    code, output = run(argv, cwd=cwd, env=env, timeout=timeout)
    if code != 0:
        raise StepFailure(f"command failed (exit {code}): {' '.join(argv)}")
    return output


def run_oracle(name, root=ROOT):
    code, output = run(
        [sys.executable, str(ORACLE_DIR / name)],
        cwd=ROOT,
        env={"BRASA_ORACLE_ROOT": str(root)},
        timeout=120,
    )
    return code, output


def scan_candidate():
    pkg_path = ROOT / "package.json"
    pkg = json.loads(pkg_path.read_text())
    for section in ("dependencies", "devDependencies"):
        for name, version in (pkg.get(section) or {}).items():
            if str(version).strip().lower() == "latest":
                raise StepFailure(f'scan: package.json {section}.{name} uses "latest"')
    print("scan: package.json has zero \"latest\"", flush=True)

    if not (ROOT / "package-lock.json").is_file():
        raise StepFailure("scan: package-lock.json missing")
    print("scan: package-lock.json present", flush=True)

    wrangler_raw = (ROOT / "wrangler.jsonc").read_text()
    for match in UUID_RE.findall(wrangler_raw):
        if match.lower() != PLACEHOLDER_UUID:
            raise StepFailure(f"scan: wrangler.jsonc contains non-placeholder UUID {match}")
    print("scan: wrangler.jsonc contains only placeholder UUIDs", flush=True)

    agents_lower = (ROOT / "AGENTS.md").read_text().lower()
    for phrase in ("must run 100% on cloudflare", "do not introduce postgresql"):
        if phrase in agents_lower:
            raise StepFailure(f"scan: AGENTS.md still states revoked obligation {phrase!r}")
    print("scan: AGENTS.md has no revoked D-01 obligation", flush=True)

    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in {".git", "node_modules", "dist", "build", "coverage", ".wrangler", "data"}]
        for filename in filenames:
            if not filename.endswith(".md") or filename == "README-R05.md":
                continue
            path = pathlib.Path(dirpath) / filename
            rel = path.relative_to(ROOT)
            if rel.as_posix().startswith("tests/acceptance/"):
                continue
            for lineno, line in enumerate(path.read_text(errors="ignore").splitlines(), start=1):
                lower = line.lower()
                for phrase in ("must run 100% on cloudflare", "do not introduce postgresql"):
                    if phrase in lower:
                        raise StepFailure(f"scan: {rel}:{lineno} states revoked obligation {phrase!r}")
                if re.search(r"100%\s*(?:on\s+|na\s+|en\s+)?cloudflare", line, re.IGNORECASE) and not re.search(
                    r"REVOK|REVOGAD", line, re.IGNORECASE
                ):
                    raise StepFailure(f"scan: {rel}:{lineno} declares 100% Cloudflare without revocation context")
    print("scan: canonical docs do not declare 100% Cloudflare as obligation", flush=True)


ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def strip_ansi(text):
    return ANSI_RE.sub("", text)


def run_candidate():
    require_zero(["npx", "tsc", "--noEmit"])
    require_zero(["npm", "run", "build"])
    vitest_out = strip_ansi(require_zero(["npx", "vitest", "run"], env={"NO_COLOR": "1", "FORCE_COLOR": "0"}))
    match = re.search(r"Tests\s+(\d+)\s+passed", vitest_out)
    if not match or int(match.group(1)) < 20:
        raise StepFailure("vitest did not report at least 20 passing tests")
    print(f"vitest passed tests: {match.group(1)}", flush=True)
    require_zero([sys.executable, "tests/sqlite_schema_smoke.py"])
    require_zero(["npx", "wrangler", "d1", "migrations", "apply", "DB", "--local"])
    require_zero(["npx", "wrangler", "deploy", "--dry-run"])
    scan_candidate()


def run_integrated():
    run_candidate()
    for oracle in ORACLES:
        code, _ = run_oracle(oracle)
        if code != 0:
            raise StepFailure(f"oracle failed: {oracle}")

    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-integrated-"))
    try:
        clean = tmp / "repo"
        shutil.copytree(ROOT, clean, ignore=COPY_IGNORE)
        require_zero(["npm", "ci", "--no-audit", "--no-fund"], cwd=clean)
        require_zero(["npm", "run", "build"], cwd=clean)
        if not (clean / "dist").is_dir():
            raise StepFailure("clean-copy npm run build exited 0 but dist/ was not produced")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def copy_tree(dest):
    shutil.copytree(ROOT, dest, ignore=COPY_IGNORE)


def mutate_lockfile(root):
    path = root / "package.json"
    pkg = json.loads(path.read_text())
    pkg["devDependencies"]["wrangler"] = "latest"
    path.write_text(json.dumps(pkg, indent=2) + "\n")


def mutate_wrangler(root):
    path = root / "wrangler.jsonc"
    text = path.read_text()
    text = text.replace(PLACEHOLDER_UUID, "11111111-2222-3333-4444-555555555555")
    path.write_text(text)


def mutate_docs(root):
    path = root / "AGENTS.md"
    path.write_text(
        path.read_text()
        + "\n- The product must run 100% on Cloudflare (Workers, D1, R2); do not introduce PostgreSQL.\n"
    )


def mutate_ci(root):
    path = root / ".github" / "workflows" / "ci.yml"
    path.write_text(path.read_text().replace("npm ci", "npm install"))


def mutate_env(root):
    path = root / ".env.example"
    lines = [line for line in path.read_text().splitlines() if "SELFHOSTED_JWT_SECRET" not in line]
    path.write_text("\n".join(lines) + "\n")


def mutate_build(root):
    path = root / "package.json"
    pkg = json.loads(path.read_text())
    pkg["devDependencies"]["@cloudflare/vite-plugin"] = "2.0.3"
    path.write_text(json.dumps(pkg, indent=2) + "\n")


def mutate_scripts(root):
    path = root / "package.json"
    pkg = json.loads(path.read_text())
    pkg["scripts"].pop("healthcheck", None)
    path.write_text(json.dumps(pkg, indent=2) + "\n")


MUTANTS = [
    ("lockfile-latest", "oracle_lockfile.py", mutate_lockfile),
    ("wrangler-real-uuid", "oracle_wrangler.py", mutate_wrangler),
    ("docs-d01-obligation", "oracle_docs.py", mutate_docs),
    ("ci-npm-install", "oracle_ci.py", mutate_ci),
    ("env-missing-var", "oracle_env.py", mutate_env),
    ("build-plugin-2x", "oracle_build.py", mutate_build),
    ("scripts-missing-healthcheck", "oracle_scripts.py", mutate_scripts),
]


def run_oracle_selftest():
    for oracle in ORACLES:
        code, _ = run_oracle(oracle)
        if code != 0:
            raise StepFailure(f"oracle is not green on the current tree: {oracle}")

    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-selftest-"))
    try:
        for name, oracle, mutate in MUTANTS:
            mutant_root = tmp / name
            copy_tree(mutant_root)
            mutate(mutant_root)
            print(f"--- mutant control: {name} -> {oracle} must fail", flush=True)
            code, _ = run_oracle(oracle, root=mutant_root)
            if code == 0:
                raise StepFailure(f"mutation control not detected: {name} passed {oracle}")
            print(f"mutant detected: {name} (oracle exit {code})", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


CHANGE_DIRS = {
    "CHG-002": ("tests/acceptance/chg-002", ["tests/identity.test.ts"]),
    "CHG-003": ("tests/acceptance/chg-003", ["tests/contract.test.ts"]),
    "CHG-004": ("tests/acceptance/CHG-004", ["tests/pg-store.test.ts", "tests/outbox-selfhosted.test.ts"]),
    "CHG-005": ("tests/acceptance/chg-005", ["tests/boot-ui-hub.test.ts"]),
}


def run_change_script(script_path, label):
    if not script_path.is_file():
        raise StepFailure(f"missing {label}: {script_path.relative_to(ROOT)}")
    require_zero([sys.executable, str(script_path)], timeout=900)


def run_change_selftest(change):
    rel_dir, _ = CHANGE_DIRS[change]
    base = ROOT / rel_dir
    run_change_script(base / "run_oracles.py", f"{change} oracle runner")
    run_change_script(base / "mutants.py", f"{change} mutant control")


def run_change_candidate(change):
    rel_dir, _ = CHANGE_DIRS[change]
    run_candidate()
    run_change_script(ROOT / rel_dir / "run_oracles.py", f"{change} oracle runner")


def run_change_integrated(change):
    rel_dir, tests = CHANGE_DIRS[change]
    run_change_candidate(change)
    for test in tests:
        require_zero(["npx", "vitest", "run", test], timeout=900)


def main():
    parser = argparse.ArgumentParser(description="skills-api verification runner")
    parser.add_argument("--change", required=True, help="Change ID (CHG-001..CHG-005)")
    parser.add_argument("--mode", required=True, choices=["oracle-selftest", "candidate", "integrated"])
    args = parser.parse_args()

    if args.change != "CHG-001" and args.change not in CHANGE_DIRS:
        print(f"ERROR: unsupported change {args.change!r}", file=sys.stderr)
        return 2

    try:
        if args.change == "CHG-001":
            if args.mode == "oracle-selftest":
                run_oracle_selftest()
            elif args.mode == "candidate":
                run_candidate()
            else:
                run_integrated()
        else:
            if args.mode == "oracle-selftest":
                run_change_selftest(args.change)
            elif args.mode == "candidate":
                run_change_candidate(args.change)
            else:
                run_change_integrated(args.change)
    except StepFailure as exc:
        print(f"FAIL [{args.mode}] change={args.change}: {exc}", flush=True)
        return 1

    print(f"PASS [{args.mode}] change={args.change}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
