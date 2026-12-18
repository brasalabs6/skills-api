# CHG-001 acceptance oracles — `brasalabs6/skills-api`

Executable RED/GREEN oracles for the P0 stabilization defects of `CHG-001`.

## Baselines

| Ref | SHA | Meaning |
|---|---|---|
| Base `main` | `a519ae9cc62fa8e1366ffcf6cc9f1e47b46936e8` | `Merge pull request #1 from brasalabs6/feat/cloudflare-registry-mvp` — defects present (RED) |
| R05 lane | `26e424b3340f85b48c3c745d700e25d6b0b8ee64` | `coord/r05_hub_skills-fc840cbc6e4fe701` — versioning + self-hosted profile consolidated (GREEN baseline for domain behavior) |

## P0 defects with evidence

| Defect | Requirement | Oracle | Evidence of RED on base |
|---|---|---|---|
| P0-1 no lockfile / `"latest"` pins | REQ-SKILLSAPI-001 | `oracle_lockfile.py` | `npm ci` fails with `EUSAGE` (no `package-lock.json`); `package.json` has `"latest"` in `@cloudflare/vite-plugin`, `@cloudflare/workers-types`, `wrangler` |
| P0-1b `vite build` broken | REQ-SKILLSAPI-002 | `oracle_build.py` | `npx vite build` fails: `Found wrangler.jsonc but no cloudflare.config.ts` (`@cloudflare/vite-plugin@2.0.3`) |
| P0-2 real Cloudflare identifiers | REQ-SKILLSAPI-004 | `oracle_wrangler.py` | `wrangler.jsonc` contains a real `database_id` UUID and `-dev` resource names; runbook contains the account subdomain |
| P0-3 D-01 still active | REQ-SKILLSAPI-005 | `oracle_docs.py` | `AGENTS.md` states "must run 100% on Cloudflare" and "do not introduce PostgreSQL"; `docs/02-architecture.md` and `docs/12-decisions-risks.md` declare D-01 approved |
| P0-5 CI installs with `npm install` | REQ-SKILLSAPI-003 | `oracle_ci.py` | `.github/workflows/ci.yml` uses `npm install --no-audit --no-fund` and lacks negative/e2e/integrated steps |
| P0-5 env incomplete | REQ-SKILLSAPI-012 | `oracle_env.py` | `.env.example` lacks all self-hosted variables |
| P0-5 no canonical scripts/runner | REQ-SKILLSAPI-007/008/013 | `oracle_scripts.py` | `package.json` lacks `verify`/`test:negative`/`test:e2e`/`migrate`/`start`/`healthcheck`; no `scripts/brasa_verify.py` |

Raw command output captured on the base checkout: `evidence/red-baseline.txt`.
Raw command output captured on the fixed candidate: `evidence/green-candidate.txt`.

## How to run

Each oracle reads the repository root from `BRASA_ORACLE_ROOT` (default: the repo containing this directory) and exits 0 on PASS, 1 on FAIL.

```sh
python3 tests/acceptance/chg-001/oracle_lockfile.py
python3 tests/acceptance/chg-001/oracle_build.py
python3 tests/acceptance/chg-001/oracle_ci.py
python3 tests/acceptance/chg-001/oracle_wrangler.py
python3 tests/acceptance/chg-001/oracle_env.py
python3 tests/acceptance/chg-001/oracle_docs.py
python3 tests/acceptance/chg-001/oracle_scripts.py
```

Single runner for all modes:

```sh
python3 scripts/brasa_verify.py --change CHG-001 --mode oracle-selftest
python3 scripts/brasa_verify.py --change CHG-001 --mode candidate
python3 scripts/brasa_verify.py --change CHG-001 --mode integrated
```

`oracle-selftest` runs the oracles against the current tree and against a temporary `/tmp` copy with one defect re-introduced per oracle (mutation control): if a mutant passes the oracle, the selftest fails.
