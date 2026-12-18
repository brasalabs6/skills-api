#!/usr/bin/env python3
"""CHG-003 oracle: db/schema.reference.sql must match migrations/0001+0002.

Checks:
  1. db/schema.reference.sql executes cleanly in an in-memory SQLite database.
  2. The set of tables equals the tables produced by applying migrations/0001
     and migrations/0002 (in order) to a fresh in-memory SQLite database.
  3. Every table has the same column set as the migrations.
  4. Every trigger and index name produced by the migrations exists in the
     reference schema (and no extra table exists).
  5. version_write_guards has no phantom workspace_id column.
  6. The reference header declares it is a reference and migrations are canonical.

Reads the repository root from BRASA_ORACLE_ROOT (default: repo containing this file).
Exit 0 = PASS, 1 = FAIL.
"""
import os
import pathlib
import sqlite3
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
MIGRATIONS = [ROOT / "migrations" / "0001_init.sql", ROOT / "migrations" / "0002_versioning_contract.sql"]
REFERENCE = ROOT / "db" / "schema.reference.sql"


def fail(message: str) -> None:
    print(f"FAIL schema_oracle: {message}")
    sys.exit(1)


def inspect(scripts: list[pathlib.Path]):
    db = sqlite3.connect(":memory:")
    try:
        for script in scripts:
            db.executescript(script.read_text())
        tables = [
            r[0]
            for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
        ]
        columns = {t: [r[1] for r in db.execute(f"PRAGMA table_info({t})")] for t in tables}
        triggers = sorted(
            r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
        )
        indexes = sorted(
            r[0]
            for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
        )
        return tables, columns, triggers, indexes
    finally:
        db.close()


def main() -> None:
    for path in MIGRATIONS + [REFERENCE]:
        if not path.is_file():
            fail(f"missing file: {path.relative_to(ROOT)}")

    mig_tables, mig_cols, mig_triggers, mig_indexes = inspect(MIGRATIONS)
    ref_tables, ref_cols, ref_triggers, ref_indexes = inspect([REFERENCE])

    if set(ref_tables) != set(mig_tables):
        missing = sorted(set(mig_tables) - set(ref_tables))
        extra = sorted(set(ref_tables) - set(mig_tables))
        fail(f"reference tables differ from migrations: missing={missing} extra={extra}")

    for table in mig_tables:
        if set(ref_cols[table]) != set(mig_cols[table]):
            missing = sorted(set(mig_cols[table]) - set(ref_cols[table]))
            extra = sorted(set(ref_cols[table]) - set(mig_cols[table]))
            fail(f"reference columns differ for {table}: missing={missing} extra={extra}")

    missing_triggers = sorted(set(mig_triggers) - set(ref_triggers))
    if missing_triggers:
        fail(f"reference schema missing triggers from migrations: {missing_triggers}")
    missing_indexes = sorted(set(mig_indexes) - set(ref_indexes))
    if missing_indexes:
        fail(f"reference schema missing indexes from migrations: {missing_indexes}")

    if "workspace_id" in ref_cols.get("version_write_guards", []):
        fail("reference version_write_guards still has phantom column workspace_id")

    header = "\n".join(REFERENCE.read_text().splitlines()[:8]).lower()
    if "reference" not in header:
        fail("reference schema header must declare it is a reference")
    if "migrations" not in header or "canonical" not in header:
        fail("reference schema header must declare migrations are the canonical source")

    print(
        "PASS schema_oracle: "
        f"{len(ref_tables)} tables, {len(ref_triggers)} triggers, {len(ref_indexes)} indexes match migrations 0001+0002"
    )


if __name__ == "__main__":
    main()
