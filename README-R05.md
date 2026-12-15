# R05 · Hub Executor (skills-api) — Catálogo Versionado Imutável Bootável

Rodada 05 · lane `r05_hub_skills` · base `main` (`a519ae9`).
Escopo de escrita: `src`, `apps`, `migrations`, `tests`, `README-R05.md`.

## T1 — Auditoria da estrutura e código existentes

### Inventário observado (antes das mudanças R05)

| Área | Arquivo | Estado observado |
|---|---|---|
| Worker Cloudflare | `src/worker.ts` | Hono app com `/healthz`, `/v1/*`, auth Access/JWT + service tokens, rotas admin/webhooks/audit/executions. Sem `/readyz`. |
| Domínio/handlers | `src/server/assets.ts` | CRUD de prompts/skills, versões imutáveis via triggers, aliases CAS, resolve, testes, reviews, playground. Sem `stable_id`/`version_id`/`content_digest`/`is_latest` explícitos, sem download com digest, sem revogação. |
| Núcleo | `src/server/core.ts` | `canonical`, `sha256` (hex puro), `validateDefinition`, `render`, `normalizeSkill`/`hydrateSkill` (R2), `aud` (D1), `encrypt`/`decrypt`. `ApiError` usa parameter properties (não executável por Node strip-types). |
| Auth | `src/server/auth.ts` | Cloudflare Access JWT + bypass local restrito a `localhost` + service tokens `reg_`. Sem identidade self-hosted sem Cloudflare. |
| Async | `src/server/async.ts` | Outbox/queue consumer e sweep de webhooks; depende de `EVENT_QUEUE` e `DB` D1. |
| Migração | `migrations/0001_init.sql` | Schema SQLite/D1 com triggers de imutabilidade de versão/audit, guards CAS de versão/alias, RBAC e outbox. `definition_hash` é hex sem prefixo; sem projeção `is_latest`; sem revogação. |
| Testes | `tests/core.test.ts`, `tests/sqlite_schema_smoke.py` | 5 testes unitários vitest e smoke Python do schema D1. Verdes na base. |
| Contrato | `contracts/openapi.yaml`, `docs/*` | Contrato REST v1 e ADRs Cloudflare-native (D-01). |

### Lacunas R05 (P0/P1 da auditoria + GOAL §2 HE / §3 / Adendo 2)

1. **Sem perfil self-hosted**: nenhum entrypoint Node/Hono bootável; `Env` exige `D1Database`, `R2Bucket`, `AI` e `Queue`; não há adapter SQLite/FS nem runner de migrations idempotente.
2. **Contrato de versionamento incompleto**: não expõe `stable_id` (família), `version_id` (conteúdo imutável), `content_digest` no formato Brasa Protocol `sha256:<hex minúsculo>`; `is_latest` não é projeção reconciliável; digest não é verificado na leitura/escrita.
3. **Sem download com verificação de digest** (conteúdo de versão e arquivos de skill).
4. **Sem revogação/retirada auditada de versão** (apenas archive de asset).
5. **Sem `/readyz`** distinto de `/healthz`.
6. **Sem idempotência HTTP** apesar da tabela `idempotency_keys` existir.
7. **Imports sem extensão `.ts`** e `ApiError` com parameter properties impedem execução direta por Node 24 strip-types.
8. **Build Vite pré-existente quebrado** com `@cloudflare/vite-plugin@2.0.3` (`Found wrangler.jsonc but no cloudflare.config.ts`), fora do escopo de escrita permitido (`vite.config.ts`/`package.json`).
9. **Conflito documental**: `AGENTS.md` ainda declara D-01 (100% Cloudflare); a decisão do operador `DECISOES-OPERADOR-2026-12-15.md` (DP-02) e `GOAL.md` §3 revogam D-01 e exigem paridade Cloudflare + self-hosted (A03). O perfil Cloudflare existente é preservado integralmente.

### Decisão de arquitetura (mínima, sem duplicar handlers)

- Reutilizar o mesmo app Hono (`src/worker.ts`) nos dois perfis.
- Self-hosted: adapters em `src/selfhosted/` (`SqliteD1` sobre `node:sqlite`, `FsBucket` sobre filesystem, runner de migrations) + entrypoint `apps/selfhosted/main.ts` com servidor HTTP Node nativo.
- Cloudflare: `src/worker.ts` + `migrations/0001_init.sql` + `0002` continuam portáveis (D1/R2/Queue/AI opcionais apenas onde já eram opcionais).
- Identidade self-hosted: JWT HS256 local via `SELFHOSTED_JWT_SECRET` (sem Cloudflare e sem bypass de dev), mantendo Access e service tokens.

## T2–T5 — Implementação e evidências

### T2 — Contrato de versionamento imutável (Brasa Protocol)

- `migrations/0002_versioning_contract.sql`: adiciona `version_id` (uuid, único) e `content_digest` (`sha256:<hex minúsculo>`) a `ai_asset_versions`, com trigger `version_contract_insert` que rejeita digest inválido/divergente; cria `ai_asset_latest` (projeção `is_latest` reconciliável, atualizada por trigger `version_latest_projection`) e `ai_asset_version_revocations` (imutável, exige motivo, RBAC publisher/admin).
- `stable_id` = `ai_assets.id` (família); `version_id` = id da linha de versão imutável; versão numérica monotônica preservada por CAS (`version_write_guards` + triggers existentes).
- `content_digest` verificado na escrita (rejeita `content_digest` divergente com 422 `digest_mismatch`) e na leitura/download/resolve (recomputa o digest do `definition_json` canônico; 409 `digest_mismatch` em corrupção).
- `is_latest` é projeção de `ai_asset_latest`; `POST /v1/admin/reconcile-latest` repara drift e audita (`asset.latest_reconciled`).
- Backfill do upgrade preserva `version_id = id` e `content_digest = sha256:<definition_hash>` das versões pré-existentes (trigger de imutabilidade suspenso apenas durante a migration).

### T3 — Perfil self-hosted completo (A03)

- `src/selfhosted/sqlite-d1.ts`: adapter `D1Database` sobre `node:sqlite` com `batch` transacional (`BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`), `withSession`, `first/all/run`.
- `src/selfhosted/fs-bucket.ts`: adapter `R2Bucket` sobre filesystem com proteção contra path traversal.
- `src/selfhosted/migrate.ts`: runner de migrations idempotente (`schema_migrations`, transação por arquivo, re-execução não reaplica).
- `apps/selfhosted/main.ts`: entrypoint executável (`node apps/selfhosted/main.ts`) com servidor HTTP Node nativo, env `PORT/HOST/SKILLS_DB_PATH/SKILLS_ASSETS_DIR`, shutdown limpo. Zero dependência de conta Cloudflare, D1/R2/Queue/AI obrigatórios.
- Identidade self-hosted: JWT HS256 local (`SELFHOSTED_JWT_SECRET`, issuer/audience configuráveis) via `jose`, integrado a `src/server/auth.ts` junto ao Access existente; bootstrap do admin inicial preservado. Service tokens `reg_` e Access continuam funcionando.
- Portabilidade Cloudflare preservada: `src/worker.ts` + `migrations/` validados com `wrangler d1 migrations apply DB --local` (exit 0) e `wrangler deploy --dry-run` (exit 0, 152 KiB).

### T4 — Entrypoint, health, publicação, busca, download e revogação

- `/healthz` (liveness) e `/readyz` (readiness: checa banco, storage e contagem de migrations; 503 quando indisponível).
- Publicação versionada: `POST /v1/{prompts|skills}` (cria v1), `POST .../versions` (CAS `expected_latest_version`, dedupe por hash), `POST .../aliases/{staging|production}` (CAS `expected_revision`, motivo obrigatório em production, gates de review/teste via triggers).
- Busca: `GET /v1/{prompts|skills}?q=` com escopo de workspace/RBAC preservado.
- Download: `GET .../download?version=N|alias=X` retorna o snapshot imutável com headers `x-content-digest`, `x-version-id`, `x-stable-id`, `x-version`; verifica digest antes de responder; 410 `version_revoked` para versões retiradas; 422 se faltam `version` e `alias`.
- Revogação/retirada: `POST .../versions/:version/revoke` (RBAC publisher/admin, motivo obrigatório, audit `asset.version_revoked`, idempotência = 409 em revogação duplicada). Versão revogada é bloqueada em resolve (410), download (410) e novas publicações de alias (422 `version_revoked` via trigger); histórico e audit permanecem legíveis.
- Idempotência HTTP: middleware `src/server/idempotency.ts` sobre a tabela `idempotency_keys` — replay idêntico devolve a mesma resposta (`idempotent-replay: true`), payload divergente com a mesma chave retorna 409 `idempotency_conflict`, falha 5xx remove a chave para retry.

### T5 — E2E real (tests/r05-skills-e2e.test.ts)

14 testes que sobem o processo real (`node apps/selfhosted/main.ts`), falam HTTP contra `127.0.0.1` e inspecionam o SQLite real:

1. `/healthz` e `/readyz` distintos, sem Cloudflare.
2. 401 sem credencial e com JWT inválido.
3. Bootstrap do admin via JWT self-hosted.
4. Publicação v1+v2 com `stable_id`, `version_id`, `content_digest`, `is_latest`; aliases production.
5. Imutabilidade da v1: conflito CAS (409), dedupe (200), UPDATE/DELETE direto no banco bloqueado por trigger, conteúdo intacto.
6. Digest adulterado: escrita rejeitada (422), download/leitura rejeitados (409) com o trigger de imutabilidade temporariamente suspenso para simular corrupção, e restauração volta a servir.
7. Download com digest verificado (header + recomputação sha256 do corpo) por versão e por alias.
8. Busca no catálogo.
9. Revogação: editor 403, motivo vazio 422, revogação 201 auditada, duplicada 409, download/resolve 410, publish 422, histórico preservado, promote v2 e resolve v2 OK.
10. Reconciliação de `is_latest` após drift manual no banco.
11. Idempotência: replay idêntico mesmo efeito, divergente 409.
12. Skill com asset de arquivo via bucket de filesystem (put/get/verify digest).
13. Restart do processo: migrations não reaplicam, versões/revogação/audit/digests preservados, busca OK.
14. Upgrade de banco 0001 populado → 0002 com backfill correto e re-execução idempotente do runner.
15. Isolamento cross-tenant: workspace de outra organização recebe 404 em leitura/download/resolve/revogação, busca vazia, audit sem vazamento e asset intacto.

### Comandos e códigos de saída (evidência)

- RED (entrypoint ausente): `npx vitest run tests/r05-skills-e2e.test.ts` → exit 1 (13 skipped, server exited 1 MODULE_NOT_FOUND).
- RED (bug real de upgrade): `npx vitest run tests/r05-skills-e2e.test.ts -t "upgrades a populated"` → exit 1 (`immutable_version` bloqueava o backfill da 0002 em banco populado).
- GREEN: `npx vitest run tests/r05-skills-e2e.test.ts` → exit 0 (15 passed); `npx vitest run` → exit 0 (20 passed).
- `npx tsc --noEmit` → exit 0.
- `python3 tests/sqlite_schema_smoke.py` → exit 0 (PASS).
- `npx wrangler d1 migrations apply DB --local` (fresh) → exit 0 (0001 + 0002 ✅).
- `npx wrangler deploy --dry-run` → exit 0 (bundle 152 KiB, bindings D1/R2/Queue/AI).

### Limitações e itens não verificados

- `vite build` permanece quebrado na base por incompatibilidade pré-existente de `@cloudflare/vite-plugin@2.0.3` com `wrangler.jsonc` (exige `cloudflare.config.ts`); arquivos de build (`vite.config.ts`, `package.json`) estão fora do escopo de escrita desta lane. O bundle do Worker foi validado via `wrangler deploy --dry-run`.
- `AGENTS.md` e `docs/02-architecture.md` ainda declaram D-01 (100% Cloudflare); a revogação formal (DP-02) exige edição de `AGENTS.md`/`docs/`, fora do escopo de escrita permitido (`src,apps,migrations,tests,README-R05.md`). Registrado aqui como divergência documental.
- Playground com `AI.run` no perfil self-hosted lança erro explícito (AI é binding Cloudflare); preview sem execução continua funcionando.
- PostgreSQL 17 local (Docker) permanece disponível para as lanes que o exigem; este serviço usa SQLite real (arquivo) no perfil self-hosted, alinhado ao padrão "SQLite local-first" e ao fato de o schema ser SQLite/D1.

