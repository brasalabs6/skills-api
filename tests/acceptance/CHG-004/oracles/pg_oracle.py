#!/usr/bin/env python3
"""Oracle CHG-004 G2: Store port + PostgreSQL adapter + PG migrations + pinned pg driver."""
import json
import os
import pathlib
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])


def fail(message: str) -> None:
    print(f"FAIL pg_oracle: {message}")
    sys.exit(1)


def main() -> None:
    port = ROOT / "src" / "server" / "store" / "port.ts"
    if not port.is_file():
        fail("src/server/store/port.ts missing")
    port_text = port.read_text()
    for token in ["interface Store", "interface StoreStatement", "prepare(", "batch(", "withSession(", "exec(", "close("]:
        if token not in port_text:
            fail(f"Store port missing member: {token!r}")

    pg_store = ROOT / "src" / "selfhosted" / "pg-store.ts"
    if not pg_store.is_file():
        fail("src/selfhosted/pg-store.ts missing")
    pg_text = pg_store.read_text()
    for token in ["class PgStore", "implements Store", "BEGIN", "COMMIT", "ROLLBACK", "translateSql", "ON CONFLICT DO NOTHING", "jsonb_array_elements_text", "UNIQUE constraint failed"]:
        if token not in pg_text:
            fail(f"PgStore missing token: {token!r}")

    pg_migrate = ROOT / "src" / "selfhosted" / "pg-migrate.ts"
    if not pg_migrate.is_file():
        fail("src/selfhosted/pg-migrate.ts missing")
    migrate_text = pg_migrate.read_text()
    for token in ["pg_advisory_lock", "schema_migrations", "checksum", "migration_checksum_mismatch", "BEGIN", "ROLLBACK"]:
        if token not in migrate_text:
            fail(f"pg-migrate missing token: {token!r}")

    pg_dir = ROOT / "migrations" / "postgres"
    if not pg_dir.is_dir():
        fail("migrations/postgres/ missing")
    sql_files = sorted(p.name for p in pg_dir.glob("*.sql"))
    if sql_files != ["0001_init.sql", "0002_versioning_contract.sql"]:
        fail(f"migrations/postgres must contain 0001_init.sql and 0002_versioning_contract.sql, found {sql_files}")
    init_sql = (pg_dir / "0001_init.sql").read_text()
    for token in [
        "CREATE TABLE ai_asset_versions",
        "CREATE TABLE event_outbox",
        "CREATE TABLE webhook_deliveries",
        "version_guard",
        "version_sequence",
        "version_immutable_update",
        "alias_guard",
        "policy_alias_insert",
        "policy_alias_update",
        "immutable_audit",
        "version_audit",
        "alias_audit_insert",
        "alias_audit_update",
        "jsonb",
    ]:
        if token not in init_sql:
            fail(f"migrations/postgres/0001_init.sql missing token: {token!r}")
    v2_sql = (pg_dir / "0002_versioning_contract.sql").read_text()
    for token in ["version_id", "content_digest", "ai_asset_latest", "ai_asset_version_revocations", "version_contract_insert", "version_latest_projection", "policy_alias_insert_revoked", "policy_alias_update_revoked", "digest_invalid"]:
        if token not in v2_sql:
            fail(f"migrations/postgres/0002_versioning_contract.sql missing token: {token!r}")

    entry = ROOT / "apps" / "selfhosted" / "main.ts"
    if not entry.is_file():
        fail("apps/selfhosted/main.ts missing")
    entry_text = entry.read_text()
    for token in ["SKILLS_STORE", "DATABASE_URL", "PgStore", "applyPostgresMigrations", "postgres_unavailable"]:
        if token not in entry_text:
            fail(f"apps/selfhosted/main.ts missing postgres wiring token: {token!r}")

    migrate_script = ROOT / "scripts" / "migrate-postgres.ts"
    if not migrate_script.is_file():
        fail("scripts/migrate-postgres.ts missing")
    if "applyPostgresMigrations" not in migrate_script.read_text():
        fail("scripts/migrate-postgres.ts does not call applyPostgresMigrations")

    pkg_path = ROOT / "package.json"
    if not pkg_path.is_file():
        fail("package.json missing")
    pkg = json.loads(pkg_path.read_text())
    deps = pkg.get("dependencies") or {}
    dev = pkg.get("devDependencies") or {}
    if "pg" not in deps:
        fail("package.json dependencies missing pg")
    if "latest" in str(deps.get("pg", "")).lower() or any(ch in str(deps.get("pg", "")) for ch in "^~*"):
        fail(f"package.json pg must be pinned exactly, found {deps.get('pg')!r}")
    if "@types/pg" not in dev:
        fail("package.json devDependencies missing @types/pg")
    scripts = pkg.get("scripts") or {}
    for name in ["migrate:postgres", "backup:selfhosted", "restore:selfhosted"]:
        if name not in scripts:
            fail(f"package.json missing script: {name}")

    lock_path = ROOT / "package-lock.json"
    if not lock_path.is_file():
        fail("package-lock.json missing")
    lock = json.loads(lock_path.read_text())
    root_pkg = (lock.get("packages") or {}).get("") or {}
    if (root_pkg.get("dependencies") or {}).get("pg") != deps.get("pg"):
        fail("package-lock.json root dependencies.pg diverges from package.json")
    if "node_modules/pg" not in (lock.get("packages") or {}):
        fail("package-lock.json has no node_modules/pg entry")

    test_file = ROOT / "tests" / "pg-store.test.ts"
    if not test_file.is_file():
        fail("tests/pg-store.test.ts missing")
    test_text = test_file.read_text()
    for token in ["SKILLS_STORE", "postgres", "version_conflict", "immutable_version", "migration_checksum_mismatch", "restore_db_destination_not_empty"]:
        if token not in test_text:
            fail(f"tests/pg-store.test.ts missing scenario token: {token!r}")

    print("PASS pg_oracle: Store port, PgStore adapter, PG migrations with ledger/checksum/lock and pinned pg driver present")


if __name__ == "__main__":
    main()
