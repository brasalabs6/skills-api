#!/usr/bin/env python3
"""Oracle CHG-004 G4: backup/restore scripts with manifest/digest and runbook."""
import os
import pathlib
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])


def fail(message: str) -> None:
    print(f"FAIL backup_oracle: {message}")
    sys.exit(1)


def main() -> None:
    backup = ROOT / "scripts" / "backup-selfhosted.ts"
    if not backup.is_file():
        fail("scripts/backup-selfhosted.ts missing")
    backup_text = backup.read_text()
    for token in ["VACUUM INTO", 'join(outDir, "manifest.json")', 'join(outDir, "manifest.sha256")', "sha256", "content_digest", "assets", "postgres", "sqlite"]:
        if token not in backup_text:
            fail(f"backup-selfhosted.ts missing token: {token!r}")

    restore = ROOT / "scripts" / "restore-selfhosted.ts"
    if not restore.is_file():
        fail("scripts/restore-selfhosted.ts missing")
    restore_text = restore.read_text()
    for token in [
        "manifest_checksum_mismatch",
        "backup_file_digest_mismatch",
        "restore_db_destination_not_empty",
        "restore_assets_destination_not_empty",
        "statSync(dbPath).size > 0",
        "pg_tables",
        "restore_version_mismatch",
        "restore_content_digest_mismatch",
        "content_digest",
        "version_id",
    ]:
        if token not in restore_text:
            fail(f"restore-selfhosted.ts missing token: {token!r}")

    runbook = ROOT / "docs" / "runbooks" / "backup-restore.md"
    if not runbook.is_file():
        fail("docs/runbooks/backup-restore.md missing")
    runbook_text = runbook.read_text()
    for token in ["backup-selfhosted.ts", "restore-selfhosted.ts", "manifest.json", "content_digest", "PostgreSQL", "SQLite", "migrate-postgres.ts"]:
        if token not in runbook_text:
            fail(f"runbook missing token: {token!r}")

    pg_test = ROOT / "tests" / "pg-store.test.ts"
    outbox_test = ROOT / "tests" / "outbox-selfhosted.test.ts"
    if not pg_test.is_file() or not outbox_test.is_file():
        fail("backup/restore drill tests missing")
    if "backup-selfhosted.ts" not in pg_test.read_text() or "restore-selfhosted.ts" not in pg_test.read_text():
        fail("tests/pg-store.test.ts does not exercise PG backup/restore")
    if "backup-selfhosted.ts" not in outbox_test.read_text() or "restore-selfhosted.ts" not in outbox_test.read_text():
        fail("tests/outbox-selfhosted.test.ts does not exercise SQLite backup/restore")

    print("PASS backup_oracle: backup/restore scripts, manifest/digest checks, drill tests and runbook present")


if __name__ == "__main__":
    main()
