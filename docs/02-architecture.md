# 02 — Arquitetura de dois perfis (D-01 REVOGADA por DP-02)

**Status:** implementado (R05 consolidada). **D-01 (histórica, REVOGADA em 2026-12-15 por DP-02 — `DECISOES-OPERADOR-2026-12-15.md`):** a obrigação anterior de rodar somente na Cloudflare foi revogada. O produto exige **paridade comportamental** entre dois perfis atrás de portas explícitas: **Cloudflare** e **Self-hosted A03** (Ramo 14: Node LTS + Hono + PostgreSQL). Ver `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`.

## Perfis

| Perfil | Compute | Persistência | Arquivos | Eventos | IA | Identidade |
|---|---|---|---|---|---|---|
| **Cloudflare** | Worker (`src/worker.ts`) | D1 (`DB`) | R2 privado (`ASSETS`) | Queues + Cron (`EVENT_QUEUE`) | Workers AI (`AI`) | Cloudflare Access + service tokens `reg_` |
| **Self-hosted A03** | Node LTS + Hono (`apps/selfhosted/main.ts`) | SQLite via `SqliteD1` (stopgap da R05 até CHG-004 trazer PostgreSQL) | `FsBucket` em filesystem | outbox no-op (entrega real em CHG-004) | stub fail-closed | JWT HS256 local (`SELFHOSTED_JWT_*`, stopgap até CHG-002) |

Ambos os perfis compartilham o mesmo app Hono (`src/worker.ts`) e as mesmas migrations (`migrations/0001_init.sql`, `migrations/0002_versioning_contract.sql`). Adaptadores do perfil self-hosted vivem em `src/selfhosted/` (`SqliteD1`, `FsBucket`, `applyMigrations`). O perfil self-hosted roda **sem conta Cloudflare** e **sem serviço central Brasa**.

## Stack e responsabilidade (perfil Cloudflare)

- **UI:** React + Vite (`src/main.tsx`), build via `vite build`; servida pelo Worker.
- **API `/v1`:** mesmo Worker, Hono, pipeline único auth/authz/schema; OpenAPI em `contracts/openapi.yaml` (em deriva — dívida de CHG-003).
- **Persistência:** Cloudflare D1/SQLite, migrações por Wrangler; JSON TEXT validado; UUIDs gerados no app.
- **Arquivos:** R2 privado content-addressed por SHA-256; definição versionada guarda manifest imutável. Sem R2 público.
- **Eventos:** outbox transacional + Queues para entrega e DLQ; Cron Trigger cada minuto varre pendências.
- **Inferência manual:** Workers AI binding `AI`; preview de texto sem inferência; teste de Skill apenas esquema/instruções (sem code execution).
- **Identidade:** Cloudflare Access para humanos; RBAC/escopo em D1; tokens `reg_*` para aplicações.
- **Logs e operação:** Workers Observability + audit append-only; ambientes `local`, `preview` e `production` isolados.

```mermaid
flowchart TD
 U[Equipe via Cloudflare Access] --> W[Cloudflare Worker - Hono + REST]
 C[Apps/agentes com token do Registry] --> A[Cloudflare Access Service Auth] --> W
 N[Self-hosted A03 - Node + Hono] --> S
 W --> S[Registry Core + AuthZ + Zod]
 S --> D[(D1 / SqliteD1)]
 S --> B[(R2 / FsBucket)]
 S --> I[Workers AI / stub fail-closed]
 D --> O[Outbox]
 O --> CR[Cron Worker]
 CR --> Q[Cloudflare Queues]
 Q --> L[Queue Consumer Webhook HMAC]
 L --> DLQ[DLQ quando falhar repetidamente]
```

## Contratos invariantes

1. Autenticar **antes** de consultar asset. RBAC determina permissões e visibilidade. Nunca confiar em workspace_id sem membership/token autorizado.
2. `ai_asset_versions`: somente INSERT. `definition_hash` depende de canonical JSON; versão antiga imutável, hash deduplicado, `notes` imutáveis. `content_digest = "sha256:" + hex_minúsculo(sha256(canonical(definition)))`; `version_id` identifica a versão imutável; `is_latest` é projeção reconciliável em `ai_asset_latest`.
3. **Concorrência de versões:** transação (`DB.batch` / `BEGIN IMMEDIATE`), precondition guard explícita (`version_write_guards`), UPDATE de `latest_version` e INSERT da versão; 409 se base obsoleta.
4. **Concorrência de aliases:** UPSERT condicional `expected_revision`/CAS; trigger grava auditoria e evento outbox NA MESMA TRANSAÇÃO. Gates de review/test verificados transacionalmente.
5. **Leitura production:** resolver alias no primário em cada requisição; sem cache mutável de aliases.
6. **Outbox:** estado/audit/evento termina no banco antes do enqueue; Queues podem reentregar, consumidor deduplica por `event_id+endpoint_id` e usa HMAC, retries e backoff.
7. **Anexos:** upload autenticado e validado; objeto SHA verificado antes do snapshot; nunca executar anexos.
8. **Dados de IA:** prompt rendering validado, sem `eval`; traces com hashes, versão exata e metadata. Um resolve não é equivalente a executar um LLM.

## Estrutura

```
src/worker.ts          # app Hono (fetch + queue + scheduled) compartilhado pelos 2 perfis
src/server/            # assets, versions, aliases, resolve, audit, tests, webhook, idempotency
src/selfhosted/        # SqliteD1, FsBucket, applyMigrations (perfil A03)
apps/selfhosted/       # entrypoint Node (PORT/HOST/SKILLS_DB_PATH/SKILLS_ASSETS_DIR)
migrations/            # SQL SQLite/D1 (0001 + 0002)
contracts/openapi.yaml # contrato REST v1 (em deriva; CHG-003)
wrangler.jsonc         # placeholders por ambiente (repo público)
```

## Trade-offs

- **Cloudflare:** D1 é SQLite, não PostgreSQL; R2 fora da transação D1; Access não substitui RBAC do app; Workers AI depende de quotas.
- **Self-hosted A03:** o SQLite da R05 é stopgap até CHG-004 (porta `Store` + PostgreSQL, Ramo 14); identidade HS256 local é stopgap até CHG-002 (OIDC plugável, Ramo 9); entrega de webhooks no self-hosted é no-op até CHG-004; playground com IA lança erro explícito no self-hosted.

**Fontes Cloudflare oficiais:**
- https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/
- https://developers.cloudflare.com/workers/configuration/cloudflare-access/
- https://developers.cloudflare.com/d1/worker-api/d1-database/
- https://developers.cloudflare.com/d1/best-practices/read-replication/
- https://developers.cloudflare.com/queues/get-started/
- https://developers.cloudflare.com/workers-ai/configuration/bindings/
- https://developers.cloudflare.com/workers/tutorials/upload-assets-with-r2/
