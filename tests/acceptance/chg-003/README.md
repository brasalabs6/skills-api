# CHG-003 acceptance oracles — `brasalabs6/skills-api`

Executable RED/GREEN oracles for the versioned catalog contract (CHG-003):
OpenAPI × implementation alignment, reconciled examples and reference schema,
`content_digest` bytes contract, import/export by digest and `skill_files` read.

## Baselines

| Ref | SHA | Meaning |
|---|---|---|
| Base `main` | `a519ae9cc62fa8e1366ffcf6cc9f1e47b46936e8` | `Merge pull request #1 from brasalabs6/feat/cloudflare-registry-mvp` — divergences present (RED) |
| R05/CHG-001 candidate | `b4e0eb7` (`work/hub-skills-contract` base) | versioning + self-hosted profile consolidated; OpenAPI still in drift (RED) |

## Divergences OpenAPI × implementation (X1–X11)

| ID | Divergence | Oracle | Resolution in CHG-003 |
|---|---|---|---|
| X1 | OpenAPI/docs declare service-token scope `executions:create`; code accepts `execution:report` (`src/worker.ts:88`) | `openapi_oracle.py` | OpenAPI enum + docs use `execution:report`; legacy scope rejected (422) |
| X2 | OpenAPI declares service-token scope `resolve`; code accepts `asset:resolve` (`src/worker.ts:88`, `src/server/assets.ts:11`) | `openapi_oracle.py` | OpenAPI enum + docs use `asset:resolve` |
| X3 | Docs declare `POST /v1/executions`; code serves `POST /v1/executions/:traceId` (`src/worker.ts:32`) and `GET /v1/executions` (`src/worker.ts:37`) | `openapi_oracle.py` | OpenAPI has `GET /v1/executions` and `POST /v1/executions/{traceId}`; docs updated |
| X4 | `docs/15-d1-transactions.md:13` cites `version_write_guards.workspace_id`, a column that does not exist (`migrations/0001_init.sql:9`) | `schema_oracle.py` | Doc pseudocode fixed; reference schema has no phantom column |
| X5 | `idempotency_keys` is used by R05 (`src/server/idempotency.ts`) but the reference schema declared a different shape (`actor_key`/`expires_at`) | `schema_oracle.py` | Reference schema regenerated from `0001`+`0002` |
| X6 | `skill_files` is written (`src/server/assets.ts`) and never read | `openapi_oracle.py` | Read and verified in resolve/download/export (`verifySkillFiles` in `src/server/importexport.ts`) |
| X7 | OpenAPI declares `/v1/health`; code serves `/healthz` and `/readyz` (`src/worker.ts:15,18`) | `openapi_oracle.py` | OpenAPI declares `/healthz` and `/readyz` |
| X8 | OpenAPI declares `/v1/service-tokens` and `/v1/service-tokens/{id}/revoke`; code serves `GET/POST /v1/admin/service-tokens` and `DELETE /v1/admin/service-tokens/:id` (`src/worker.ts:81,86,94`) | `openapi_oracle.py` | OpenAPI declares the admin paths |
| X9 | OpenAPI declares `test-runs` and `files/validate`; real route is `POST /v1/{prompts\|skills}/{id}/test-cases/{testId}/run` (`src/server/assets.ts:186`) | `openapi_oracle.py` | Ghost paths removed; real route documented |
| X10 | `examples/skill.json` uses `content_hash`; real contract is `definition_hash`/`content_digest` | `examples_oracle.py` | Examples carry `definition_hash`/`content_digest` matching canonical bytes |
| X11 | `db/schema.reference.sql` has 19 tables vs 20 in `0001` + `0002` tables (`ai_asset_latest`, `ai_asset_version_revocations`, `alias_write_guards`) | `schema_oracle.py` | Reference regenerated from migrations (22 tables, 18 triggers, 6 indexes) |

Additional contract checks enforced by `openapi_oracle.py`:

- Every OpenAPI path+method exists in the real Hono app and every real route is declared.
- No ghost paths (`/v1/health`, `/v1/service-tokens*`, `test-runs`, `files/validate`).
- Service-token scope enums are exactly `asset:resolve` and `execution:report`.
- `content_digest` bytes contract is declared (canonical JSON of normalized `definition`, `sha256:<hex>` lowercase).
- Versioning fields (`stable_id`, `version_id`, `content_digest`, `is_latest`, `revoked`, `deduplicated`), download headers (`x-content-digest`, `x-version-id`, `x-stable-id`, `x-version`) and the real error codes are documented.
- `skill_files` is not write-only dead storage (X6).

## Layout

```
tests/acceptance/chg-003/
  README.md
  run_oracles.py          # runs every oracle, exits 0 only if all pass
  mutants.py              # mutation control: each mutant must make its oracle FAIL
  oracles/
    openapi_oracle.py
    schema_oracle.py
    examples_oracle.py
  evidence/
    red-baseline.txt      # oracles against git archive a519ae9 (RED)
    green-candidate.txt   # oracles against the candidate (GREEN)
    oracle-candidate.txt  # run_oracles.py output on the candidate
    oracle-selftest.txt   # mutants.py output (13 mutants killed)
```

The canonical directory is `tests/acceptance/chg-003/` (lowercase, matching the
`tests/acceptance/chg-001/` convention used by `scripts/brasa_verify.py`).

## How to run

```sh
python3 tests/acceptance/chg-003/run_oracles.py
python3 tests/acceptance/chg-003/mutants.py
BRASA_ORACLE_ROOT=/tmp/checkout python3 tests/acceptance/chg-003/run_oracles.py
```

Each oracle reads the repository root from `BRASA_ORACLE_ROOT` (default: the
repo containing this directory) and exits 0 on PASS, 1 on FAIL.

## Evidence

- RED on base `a519ae9`: `evidence/red-baseline.txt` (all three oracles fail).
- GREEN on candidate: `evidence/green-candidate.txt`, `evidence/oracle-candidate.txt`.
- Mutation control: `evidence/oracle-selftest.txt` (13/13 mutants killed).
