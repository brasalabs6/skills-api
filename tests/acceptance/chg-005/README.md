# CHG-005 acceptance oracles — `brasalabs6/skills-api`

Executable RED/GREEN oracles for CHG-005 (boot dos dois perfis, UI self-hosted e
superfície de consumo Hub `/v1/hub/*`).

## Baseline

| Ref | SHA | Meaning |
|---|---|---|
| Base worktree (`work/hub-skills-boot`) | `91a6a70894510fb8adc52432322d2aaeb4bddb4d` | Defeitos presentes (RED) |

## Defeitos cobertos

| Defeito | Goal | Oracle | Evidência RED na base |
|---|---|---|---|
| Boot self-hosted não serve a UI React (`/` → 404; sem `SKILLS_UI_DIR`/`dist/client`; sem `ui_not_built`) | G2 | `oracles/boot_oracle.py` | `GET /` e `GET /prompts` → 404; `main.ts` sem serviço estático |
| `/readyz` não distingue dependências por perfil (sem `checks.ui`; `ui: ok/missing` self-hosted, `n/a` Cloudflare) | G2 | `oracles/profile_oracle.py` | `readyz` sem `ui`; `worker.ts` sem ramo por perfil |
| Superfície Hub (`/v1/hub/catalog`, `/assets/:stableId`, `/resolve`, `/download/:stableId`) ausente | G3 | `oracles/hub_oracle.py` | `src/server/hub/` ausente; `/v1/hub/*` → 404 |

Raw command output captured on the base checkout: `evidence/red-baseline.txt`.
Raw command output captured on the fixed candidate: `evidence/green-candidate.txt`.
Oracle self-test and candidate runs: `evidence/oracle-selftest.txt`, `evidence/oracle-candidate.txt`.

## Oracles

| Oracle | File | Checks |
|---|---|---|
| boot | `oracles/boot_oracle.py` | `apps/selfhosted/main.ts` serve `dist/client` (`SKILLS_UI_DIR` override) no mesmo host: `/` HTML, `/assets/*` JS/CSS com content-type, fallback SPA (`/prompts`), `/v1/*` não interceptado, `/healthz` 200, `/readyz` 200 com `profile: selfhosted`, `ui: ok`, `migrations >= 2`; sem UI → `/` 503 `ui_not_built`, `/readyz` 503 `ui: missing`, API viva |
| hub | `oracles/hub_oracle.py` | `src/server/hub/index.ts` montado em `/v1/hub`; catálogo paginado determinístico (`updated_at DESC, id ASC`, `next_cursor`) com `stable_id`/`latest_version`/`latest_version_id`/`latest_content_digest`/`aliases`/`revoked_versions`; asset com versões `is_latest`/`revoked`; resolve por alias/version/version_id com headers `x-content-digest`/`x-version-id`/`x-stable-id`/`x-version`; download com sha256 recomputado; revogada → 410; cross-tenant → 404; token sem `asset:resolve` → 403; `ref` XOR → 422; OpenAPI documenta `/v1/hub/*` |
| profile | `oracles/profile_oracle.py` | boot self-hosted sem nenhuma env Cloudflare (Access/OIDC/D1/R2/Queues/AI) reporta `profile: selfhosted`, `database/storage: ok`, `ui: ok`; UI e API no mesmo host; entrypoint sem imports `cloudflare:*`; Worker `/readyz` reporta `ui: n/a` no perfil Cloudflare |

Os oráculos combinam verificação estática sobre `BRASA_ORACLE_ROOT` com um probe
comportamental (`helpers/probe.mjs`) que sobe o entrypoint Node real
(`apps/selfhosted/main.ts`), SQLite real (`node:sqlite`) e bucket de filesystem
real — sem Cloudflare e sem mock. O probe executa `npx vite build` se
`dist/client/index.html` ainda não existir.

## How to run

```sh
python3 tests/acceptance/chg-005/run_oracles.py
python3 tests/acceptance/chg-005/mutants.py
```

`run_oracles.py` executa todos os oráculos de `tests/acceptance/chg-005/oracles/`
e sai 0 somente se todos passarem. `mutants.py` copia o repositório para `/tmp`,
reintroduz um defeito por mutante e exige que o oráculo correspondente falhe;
sai 0 somente se todos os mutantes forem mortos:

| Mutante | Defeito reintroduzido | Oráculo que deve falhar |
|---|---|---|
| `ui-service-removed` | `main.ts` deixa de servir a UI estática | `boot_oracle.py` |
| `hub-resolve-route-removed` | rota `POST /v1/hub/resolve` renomeada | `hub_oracle.py` |
| `hub-digest-headers-removed` | headers de digest removidos de resolve/download | `hub_oracle.py` |
