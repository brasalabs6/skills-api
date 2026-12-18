#!/usr/bin/env python3
"""Mutation control for the CHG-003 oracles.

Each mutant re-introduces one real contract defect (X1..X11) into a disposable
copy of the repository under /tmp and requires the matching oracle to FAIL.
Exits 0 only when every mutant is killed (oracle exit != 0).
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ORACLES = HERE / "oracles"
TIMEOUT = 180
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", "dist", "build", "coverage", ".wrangler", "data")


def copy_tree(dest: pathlib.Path) -> None:
    shutil.copytree(ROOT, dest, ignore=COPY_IGNORE)
    src_modules = ROOT / "node_modules"
    if src_modules.is_dir():
        os.symlink(src_modules, dest / "node_modules")


def replace_once(path: pathlib.Path, old: str, new: str) -> None:
    text = path.read_text()
    if old not in text:
        raise RuntimeError(f"mutant anchor not found in {path.relative_to(ROOT)}: {old!r}")
    path.write_text(text.replace(old, new, 1))


def mutate_x1_legacy_execution_scope(root: pathlib.Path) -> None:
    replace_once(
        root / "contracts/openapi.yaml",
        '            - asset:resolve\n            - execution:report\n          description: Default ["asset:resolve"]',
        '            - asset:resolve\n            - executions:create\n          description: Default ["asset:resolve"]',
    )


def mutate_x2_legacy_resolve_scope(root: pathlib.Path) -> None:
    replace_once(
        root / "contracts/openapi.yaml",
        '            - asset:resolve\n            - execution:report\n          description: Default ["asset:resolve"]',
        '            - resolve\n            - execution:report\n          description: Default ["asset:resolve"]',
    )


def mutate_x3_post_executions_without_trace(root: pathlib.Path) -> None:
    replace_once(
        root / "contracts/openapi.yaml",
        "  /v1/executions:\n    get:\n",
        "  /v1/executions:\n    post:\n      operationId: report_execution_ghost\n      summary: ghost\n      tags:\n      - Runtime\n      responses:\n        '200':\n          description: ok\n    get:\n",
    )


def mutate_x4_phantom_workspace_id(root: pathlib.Path) -> None:
    path = root / "db/schema.reference.sql"
    text = path.read_text()
    new_text, count = re.subn(
        r"CREATE TABLE version_write_guards\([^;]*\);",
        "CREATE TABLE version_write_guards(id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES ai_assets(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id), expected_latest_version INTEGER NOT NULL);",
        text,
        count=1,
    )
    if count != 1:
        raise RuntimeError("mutant anchor not found: version_write_guards")
    path.write_text(new_text)


def mutate_x5_drop_idempotency_keys(root: pathlib.Path) -> None:
    path = root / "db/schema.reference.sql"
    text = path.read_text()
    new_text, count = re.subn(r"CREATE TABLE idempotency_keys\([^;]*\);", "", text, count=1)
    if count != 1:
        raise RuntimeError("mutant anchor not found: idempotency_keys")
    path.write_text(new_text)


def mutate_x6_dead_skill_files_read(root: pathlib.Path) -> None:
    path = root / "src/server/importexport.ts"
    text = path.read_text()
    if "FROM skill_files" not in text:
        raise RuntimeError("mutant anchor not found: FROM skill_files")
    path.write_text(text.replace("FROM skill_files", "FROM skill_files_unused"))


def mutate_x7_v1_health_path(root: pathlib.Path) -> None:
    path = root / "contracts/openapi.yaml"
    text = path.read_text()
    anchor = "  /healthz:\n"
    if anchor not in text:
        raise RuntimeError("mutant anchor not found: /healthz")
    text = text.replace(anchor, "  /v1/health:\n    get:\n      operationId: health_ghost\n      summary: ghost\n      tags:\n      - Ops\n      security: []\n      responses:\n        '200':\n          description: ok\n  /healthz:\n", 1)
    path.write_text(text)


def mutate_x8_legacy_service_tokens_path(root: pathlib.Path) -> None:
    path = root / "contracts/openapi.yaml"
    text = path.read_text()
    anchor = "  /v1/admin/service-tokens:\n"
    if anchor not in text:
        raise RuntimeError("mutant anchor not found: /v1/admin/service-tokens")
    text = text.replace(anchor, "  /v1/service-tokens:\n    post:\n      operationId: create_service_token_ghost\n      summary: ghost\n      tags:\n      - Access\n      responses:\n        '200':\n          description: ok\n  /v1/admin/service-tokens:\n", 1)
    path.write_text(text)


def mutate_x9_ghost_test_runs(root: pathlib.Path) -> None:
    path = root / "contracts/openapi.yaml"
    text = path.read_text()
    anchor = "  /v1/skills/{id_or_name}/test-cases/{testId}/run:\n"
    if anchor not in text:
        raise RuntimeError("mutant anchor not found: test-cases/{testId}/run")
    text = text.replace(anchor, "  /v1/skills/{id_or_name}/test-runs:\n    post:\n      operationId: run_skill_test_case_ghost\n      summary: ghost\n      tags:\n      - Skills\n      responses:\n        '200':\n          description: ok\n  /v1/skills/{id_or_name}/test-cases/{testId}/run:\n", 1)
    path.write_text(text)


def mutate_x10_legacy_content_hash(root: pathlib.Path) -> None:
    path = root / "examples/skill.json"
    text = path.read_text()
    if '"content_digest"' not in text:
        raise RuntimeError("mutant anchor not found: content_digest in examples/skill.json")
    text = text.replace('"content_digest"', '"content_hash"', 1)
    path.write_text(text)


def mutate_x11_missing_reference_table(root: pathlib.Path) -> None:
    path = root / "db/schema.reference.sql"
    text = path.read_text()
    new_text, count = re.subn(r"CREATE TABLE ai_asset_latest\([^;]*\);", "", text, count=1)
    if count != 1:
        raise RuntimeError("mutant anchor not found: ai_asset_latest")
    path.write_text(new_text)


def mutate_digest_bytes_not_declared(root: pathlib.Path) -> None:
    path = root / "contracts/openapi.yaml"
    text = path.read_text()
    new_text = re.sub(r"canonical", "serialized", text, flags=re.IGNORECASE)
    if new_text == text:
        raise RuntimeError("mutant anchor not found: canonical in openapi")
    path.write_text(new_text)


def mutate_example_digest_mismatch(root: pathlib.Path) -> None:
    path = root / "examples/prompt.json"
    text = path.read_text()
    new_text, count = re.subn(r'"content_digest": "sha256:[0-9a-f]{64}"', '"content_digest": "sha256:' + "0" * 64 + '"', text, count=1)
    if count != 1:
        raise RuntimeError("mutant anchor not found: prompt content_digest")
    path.write_text(new_text)


MUTANTS = [
    ("x1-legacy-execution-scope", "openapi_oracle.py", mutate_x1_legacy_execution_scope),
    ("x2-legacy-resolve-scope", "openapi_oracle.py", mutate_x2_legacy_resolve_scope),
    ("x3-post-executions-no-trace", "openapi_oracle.py", mutate_x3_post_executions_without_trace),
    ("x4-phantom-workspace-id", "schema_oracle.py", mutate_x4_phantom_workspace_id),
    ("x5-missing-idempotency-keys", "schema_oracle.py", mutate_x5_drop_idempotency_keys),
    ("x6-dead-skill-files-read", "openapi_oracle.py", mutate_x6_dead_skill_files_read),
    ("x7-v1-health-ghost", "openapi_oracle.py", mutate_x7_v1_health_path),
    ("x8-legacy-service-tokens-path", "openapi_oracle.py", mutate_x8_legacy_service_tokens_path),
    ("x9-ghost-test-runs", "openapi_oracle.py", mutate_x9_ghost_test_runs),
    ("x10-legacy-content-hash", "examples_oracle.py", mutate_x10_legacy_content_hash),
    ("x11-missing-reference-table", "schema_oracle.py", mutate_x11_missing_reference_table),
    ("digest-bytes-not-declared", "openapi_oracle.py", mutate_digest_bytes_not_declared),
    ("example-digest-mismatch", "examples_oracle.py", mutate_example_digest_mismatch),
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
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-chg003-mutants-"))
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
