#!/usr/bin/env python3
"""Run every CHG-002 oracle in tests/acceptance/chg-002/oracles/.

Usage:
  python3 tests/acceptance/CHG-002/run_oracles.py
  BRASA_ORACLE_ROOT=/tmp/checkout python3 tests/acceptance/CHG-002/run_oracles.py

Exits 0 only when all oracles pass. Every subprocess is invoked by argv with a
bounded timeout and its exit code is propagated faithfully.
"""
import os
import pathlib
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or HERE.parents[2])
ORACLES_DIR = HERE.parent / "chg-002" / "oracles"
TIMEOUT = 240


def main() -> int:
    if not ORACLES_DIR.is_dir():
        print(f"FAIL run_oracles: missing directory {ORACLES_DIR}", flush=True)
        return 1
    oracles = sorted(ORACLES_DIR.glob("*.py"))
    if not oracles:
        print("FAIL run_oracles: no oracle scripts found", flush=True)
        return 1
    env = os.environ.copy()
    env["BRASA_ORACLE_ROOT"] = str(ROOT)
    failed = []
    for oracle in oracles:
        print(f"$ python3 {oracle.relative_to(HERE.parents[2])}", flush=True)
        try:
            proc = subprocess.run(
                [sys.executable, str(oracle)],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            print(f"TIMEOUT after {TIMEOUT}s: {oracle.name}", flush=True)
            failed.append(oracle.name)
            continue
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        print(f"exit={proc.returncode}", flush=True)
        if proc.returncode != 0:
            failed.append(oracle.name)
    if failed:
        print("FAIL run_oracles: " + ", ".join(failed), flush=True)
        return 1
    print(f"PASS run_oracles: {len(oracles)} oracles green", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
