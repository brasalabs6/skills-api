#!/usr/bin/env python3
"""Mutation control for CHG-004 oracles.

Copies the repository to a disposable /tmp directory, re-introduces one defect per
mutant, and requires the matching oracle to FAIL. Exit 0 only when every mutant is
killed (oracle exit != 0).
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
ORACLE_DIR = pathlib.Path(__file__).resolve().parent / "oracles"
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", "dist", "build", "coverage", ".wrangler", "data")
TIMEOUT = 120


def mutate_outbox_noop(root: pathlib.Path) -> None:
    path = root / "apps" / "selfhosted" / "main.ts"
    text = path.read_text()
    text = re.sub(
        r"send:\s*async\s*\(message:\s*\{[^}]*\}\)\s*=>\s*\{[^}]*\}",
        "send: async () => {}",
        text,
        count=1,
        flags=re.DOTALL,
    )
    path.write_text(text)


def mutate_outbox_no_sweep(root: pathlib.Path) -> None:
    path = root / "apps" / "selfhosted" / "main.ts"
    text = path.read_text()
    text = text.replace("setInterval(() => {\n  void runSweep();\n}, sweepIntervalMs);", "")
    path.write_text(text)


def mutate_pg_missing_adapter(root: pathlib.Path) -> None:
    (root / "src" / "selfhosted" / "pg-store.ts").unlink()


def mutate_pg_missing_migration(root: pathlib.Path) -> None:
    (root / "migrations" / "postgres" / "0002_versioning_contract.sql").unlink()


def mutate_pg_unpinned_driver(root: pathlib.Path) -> None:
    path = root / "package.json"
    text = path.read_text()
    text = text.replace('"pg": "8.23.1"', '"pg": "latest"')
    path.write_text(text)


def mutate_pg_no_checksum(root: pathlib.Path) -> None:
    path = root / "src" / "selfhosted" / "pg-migrate.ts"
    text = path.read_text()
    text = text.replace("if (existing !== checksum) throw new Error(`migration_checksum_mismatch:${file}`);", "")
    path.write_text(text)


def mutate_backup_missing_manifest(root: pathlib.Path) -> None:
    path = root / "scripts" / "backup-selfhosted.ts"
    text = path.read_text()
    text = text.replace('writeFileSync(join(outDir, "manifest.json"), body);', "")
    path.write_text(text)


def mutate_restore_no_nonempty_check(root: pathlib.Path) -> None:
    path = root / "scripts" / "restore-selfhosted.ts"
    text = path.read_text()
    text = text.replace('if (existsSync(dbPath) && statSync(dbPath).size > 0) throw new Error("restore_db_destination_not_empty");', "")
    path.write_text(text)


def mutate_runbook_missing(root: pathlib.Path) -> None:
    (root / "docs" / "runbooks" / "backup-restore.md").unlink()


MUTANTS = [
    ("outbox-noop-send", "outbox_oracle.py", mutate_outbox_noop),
    ("outbox-no-sweep-timer", "outbox_oracle.py", mutate_outbox_no_sweep),
    ("pg-missing-adapter", "pg_oracle.py", mutate_pg_missing_adapter),
    ("pg-missing-migration", "pg_oracle.py", mutate_pg_missing_migration),
    ("pg-unpinned-driver", "pg_oracle.py", mutate_pg_unpinned_driver),
    ("pg-no-checksum-check", "pg_oracle.py", mutate_pg_no_checksum),
    ("backup-missing-manifest", "backup_oracle.py", mutate_backup_missing_manifest),
    ("restore-no-nonempty-check", "backup_oracle.py", mutate_restore_no_nonempty_check),
    ("runbook-missing", "backup_oracle.py", mutate_runbook_missing),
]


def main() -> int:
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-chg004-mutants-"))
    try:
        base = tmp / "base"
        shutil.copytree(ROOT, base, ignore=COPY_IGNORE)
        for name, oracle, mutate in MUTANTS:
            mutant_root = tmp / name
            shutil.copytree(base, mutant_root)
            mutate(mutant_root)
            env = os.environ.copy()
            env["BRASA_ORACLE_ROOT"] = str(mutant_root)
            proc = subprocess.run(
                [sys.executable, str(ORACLE_DIR / oracle)],
                cwd=str(mutant_root),
                env=env,
                capture_output=True,
                text=True,
                timeout=TIMEOUT,
            )
            output = ((proc.stdout or "") + (proc.stderr or "")).strip()
            if proc.returncode == 0:
                print(f"SURVIVED mutant {name}: {oracle} passed on the mutated tree", file=sys.stderr)
                print(output, file=sys.stderr)
                return 1
            print(f"killed mutant {name}: {oracle} exit {proc.returncode} ({output.splitlines()[0] if output else ''})")
        print(f"PASS mutants: {len(MUTANTS)} mutants killed")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
