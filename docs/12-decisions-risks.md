# 12 — ADRs, decisões e riscos

## Decisão revogada

- **D-01 [REVOKED / REVOGADA em 2026-12-15 por DP-02]** — a decisão histórica "100% Cloudflare, sem PostgreSQL" foi revogada pelo proprietário em `DECISOES-OPERADOR-2026-12-15.md` (DP-02). Vigora a **paridade comportamental Cloudflare + Self-hosted A03** atrás de portas (Ramo 14: Node LTS + Hono + PostgreSQL no self-hosted). Ver `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`.

## ADRs de implementação

| ID | Estado | Decisão/proposta | Alternativa/trigger |
|---|---|---|---|
| ADR-0001 | ACEITA | Paridade Cloudflare + Self-hosted A03 atrás de portas (DP-02) | ver `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md` |
| D-02 | PROPOSED | Cloudflare Access human auth + RBAC D1 + Registry API tokens; self-hosted usa JWT HS256 local como stopgap | OIDC plugável em CHG-002 (Ramo 9) |
| D-03 | PROPOSED | React + Vite no perfil Cloudflare | Next.js/vinext só após PoC |
| D-04 | PROPOSED | Workers AI para playground; Skills apenas instruções, sem tools | stub fail-closed no self-hosted |
| D-05 | PROPOSED | Review para production configurável por workspace, piloto `require_review=0` | dois revisores se exigido |
| D-06 | PROPOSED | Traces de input/output sem payload bruto; somente hashes e metadata | retenção explícita se armazenar payload |
| D-07 | PROPOSED | Leitura de alias no primário, sem cache mutável | cache invalidável apenas com métrica |
| D-08 | PROPOSED | R2 privado (Cloudflare) / FsBucket (self-hosted) para anexos, SHA256 e GC órfão | D1 JSON inline (menor flexibilidade) |
| D-09 | PROPOSED | Outbox + Queues/DLQ + Cron no Cloudflare; outbox no-op no self-hosted até CHG-004 | polling Cron com mais atraso |
| D-10 | PROPOSED | Aliases fixos `staging/production` + versões inteiras monotônicas | custom aliases/semver adiados |
| D-11 | PROPOSED | Membros internos e escopos `private/workspace` | project/organization scopes futura evolução |
| D-12 | PROPOSED | Controle financeiro Workers AI: quota/token allowlist | bloquear inferência manual quando orçamento atingir limite |
| D-13 | PROPOSED | Hostname e Access policy única para browser e consumers | dividir API em segundo Worker/host CF se auth conflitar |

**Separar fonte e decisão:** PDFs PRD/RFC/produto exigem Postgres/JSONB como **arquitetura originalmente proposta**; a escolha posterior de D1 foi revogada por DP-02. Requisitos funcionais originais continuam. Veja `docs/16-cloudflare-source-deltas.md`.

## Dívidas conhecidas (mapeadas por Change)

| Dívida | Estado | Change dona |
|---|---|---|
| OpenAPI em deriva (`contracts/openapi.yaml`): paths `/v1/health` vs `/healthz`, `/v1/service-tokens` vs `/v1/admin/service-tokens`, `test-runs`/`files/validate` fantasma, campos de versionamento ausentes | Aberta; nenhum consumidor novo deve ser construído sobre o OpenAPI atual | **CHG-003** |
| SQLite (`SqliteD1`) como persistência do perfil self-hosted em vez de PostgreSQL (Ramo 14) | Stopgap documentado da R05 | **CHG-004** (porta `Store` + PostgreSQL) |
| Identidade self-hosted via JWT HS256 local (`SELFHOSTED_JWT_*`) em vez de OIDC plugável (Ramo 9) | Stopgap documentado da R05 | **CHG-002** (porta `IdentityProvider`) |
| Outbox self-hosted no-op (`EVENT_QUEUE.send` vazio); entrega real de webhooks no self-hosted | Pendente | **CHG-004** |
| Suspensão controlada do trigger `version_immutable_update` durante o backfill da migration `0002_versioning_contract.sql` | Nota de ADR pendente; janela restrita à transação da migration (runner transacional por arquivo, `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`); sem exposição externa | ADR futuro / CHG-004 |

## Gate de decisão antes do provisionamento

1. Confirmar hostname/domínio e quem acessará o Studio.
2. Escolher modelo Workers AI disponível, orçamento mensal e limite de requisições/tokens.
3. Confirmar se review é obrigatório em produção no piloto.
4. Definir níveis/tempo de retenção de executions/audit e owner da operação.
5. Definir consumidor piloto real do endpoint `/v1/.../resolve` e serviço que receberá webhook teste.

## Matriz de riscos

| Risco | Severidade | Mitigação/gate |
|---|---|---|
| D1 SQLite não compatível com Postgres SQL | ALTA | testar `migrations/0001_init.sql` em D1 local, sem SQL Postgres |
| Access validado só no frontend | CRÍTICA | middleware Worker + verificação JWT + testes forjados |
| Alias production incorreto após corrida | CRÍTICA | primário, UPSERT CAS, triggers audit/outbox, tests concorrência |
| Gate review/test race | ALTA | trigger/consulta transacional no mesmo write de publish |
| Queues entrega duplicada ou perde push | ALTA | outbox/cron/retries/lease/idempotência |
| R2 object upload sem snapshot | MÉDIA | checksum e GC seguro de órfãos |
| LLM custos excedem budget | MÉDIA | orçamento, token limit e rate-limit |
| Webhook SSRF e secret leakage | ALTA | allowlist HTTPS, sem redirect, HMAC/secret encrypted |
| Imutabilidade quebrada | CRÍTICA | SQLite triggers + read-only admin/isolamento + testes |
| D1 backup restore acidental | ALTA | ensaio apenas em BD isolado, mudanças remotas aprovadas |
| Dependência de plano Cloudflare | MÉDIA | validar quotas e disponibilidade por plano antes de deploy |
| Identificador real vazado no repo público | ALTA | placeholders em `wrangler.jsonc` + scan executável (`brasa_verify`) |

## Adversarial checks não negociáveis

Cross-workspace por UUID/slug; user Header spoof; bearer token revogado; edição de uma versão antiga; dois alias CAS simultâneos; update com review/test stale; eventos duplicados; R2 blob órfão; webhook loopback/redirect; Workers AI sem binding/mode; D1 backup restaurado para ambiente distinto.
