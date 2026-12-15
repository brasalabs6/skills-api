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

(preenchido ao final da execução)
