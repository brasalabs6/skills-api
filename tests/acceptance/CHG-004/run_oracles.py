#!/usr/bin/env python3
"""Run all CHG-004 acceptance oracles against the current tree (or BRASA_ORACLE_ROOT).

Exit 0 only when every oracle in tests/acceptance/CHG-004/oracles/ passes.
"""
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
ORACLE_DIR = pathlib.Path(__file__).resolve().parent / "oracles"
TIMEOUT = 120


def main() -> int:
    oracles = sorted(ORACLE_DIR.glob("*.py"))
    if not oracles:
        print("FAIL run_oracles: no oracle files found", file=sys.stderr)
        return 1
    env = os.environ.copy()
    env["BRASA_ORACLE_ROOT"] = str(ROOT)
    failed = []
    for oracle in oracles:
        proc = subprocess.run(
            [sys.executable, str(oracle)],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=TIMEOUT,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        print(f"--- {oracle.name} (exit {proc.returncode})")
        if output:
            print(output)
        if proc.returncode != 0:
            failed.append(oracle.name)
    if failed:
        print("FAIL run_oracles: " + ", ".join(failed), file=sys.stderr)
        return 1
    print(f"PASS run_oracles: {len(oracles)} oracles green")
    return 0


if __name__ == "__main__":
    sys.exit(main())
