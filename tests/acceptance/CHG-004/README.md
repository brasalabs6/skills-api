# CHG-004 acceptance oracles — `brasalabs6/skills-api`

Executable RED/GREEN oracles for CHG-004 (persistência plena: PostgreSQL, outbox real e backup/restore).

## Baseline

| Ref | SHA | Meaning |
|---|---|---|
| Base worktree (`work/hub-skills-outbox-pg`) | `b4e0eb7bd7676e45c98a1f6cdcf6dc8daabbc9f3` | Defeitos presentes (RED) |

## Defeitos cobertos

| Defeito | Goal | Oracle | Evidência RED na base |
|---|---|---|---|
| Outbox self-hosted no-op (`EVENT_QUEUE.send` vazio em `apps/selfhosted/main.ts`): webhooks nunca entregues no perfil Node | G3 | `oracles/outbox_oracle.py` | `send: async () => {}` presente; sem `sweep`/`processEvent` no entrypoint; sem `tests/outbox-selfhosted.test.ts` |
| Sem porta `Store` nem adaptador PostgreSQL (Ramo 14): persistência só SQLite/D1 | G2 | `oracles/pg_oracle.py` | `src/server/store/` ausente; `src/selfhosted/pg-store.ts` ausente; `migrations/postgres/` ausente; `pg` fora de `package.json` |
| Sem backup/restore com manifesto/digest nem runbook | G4 | `oracles/backup_oracle.py` | `scripts/backup-selfhosted.ts`, `scripts/restore-selfhosted.ts` e `docs/runbooks/backup-restore.md` ausentes |

Raw command output captured on the base checkout: `evidence/red-baseline.txt`.
Raw command output captured on the fixed candidate: `evidence/green-candidate.txt`.
Oracle self-test and candidate runs: `evidence/oracle-selftest.txt`, `evidence/oracle-candidate.txt`.

## How to run

Each oracle reads the repository root from `BRASA_ORACLE_ROOT` (default: the repo containing this directory) and exits 0 on PASS, 1 on FAIL.

```sh
python3 tests/acceptance/CHG-004/run_oracles.py
python3 tests/acceptance/CHG-004/mutants.py
```

`mutants.py` copies the repository to `/tmp`, re-introduces one defect per mutant and requires the matching oracle to fail; it exits 0 only when every mutant is killed.
