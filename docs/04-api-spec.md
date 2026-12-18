# 04 — API REST v1: contratos e exemplos

**Base pública:** `/v1`. Inspirada em F2 §15 e F3 §13. O arquivo `contracts/openapi.yaml` fornece modelo inicial OpenAPI. Não tratar contrato mínimo como implementação completa; ampliar schema/endpoint antes de codificar cada feature.

## Convenções

- HTTPS obrigatório fora de localhost; `Authorization: Bearer <token>` em integração; sessão Auth segura (cookie HttpOnly) na UI.
- `X-Workspace-Id` obrigatório quando o usuário tem mais de um; cabeçalho **não autoriza**: membership sempre verificada.
- UUIDs expostos e nomes slugs; quando `id_or_name` é nome, lookup condicionado ao tipo e workspace autenticado.
- Todas as mutações críticas aceitam `Idempotency-Key` (scope: actor+method+path+payload hash; janela 24h proposta).
- `X-Request-Id` aceito ou gerado; `trace_id` na resposta de resolve; paginação `?limit=25&cursor=...` com `limit<=100`.
- UTC RFC3339; custo em USD quando fornecido; sem converter moeda automaticamente.
- Erros `{"error":{"code":"...","message":"...","details":{}}}`; erro inesperado não revela stack/SQL.
- Padrões HTTP: 200 leitura/atualização, 201 criação, 202 operação assíncrona, 204 delete, 400 invalid, 401 unauth, 403 forbidden, 404 ocultar asset sem permissão, 409 conflito, 422 validation, 429 rate-limited, 5xx infra.

## Endpoints por família

O contrato normativo é `contracts/openapi.yaml` (v0.3.0, CHG-003), alinhado à implementação real (`src/worker.ts`, `src/server/assets.ts`, `src/server/importexport.ts`). Todas as rotas `/v1/*` exigem autenticação (humano ou service token) e mesma origem em mutações.

| Método | Rota | Quem | Ação |
|---|---|---|---|
| GET | `/healthz` | interno/infra | liveness; não vaza metadata |
| GET | `/readyz` | interno/infra | readiness por perfil com `database`, `storage`, `migrations`, `profile` e `ui` (`ok`/`missing` no self-hosted; `n/a` no Cloudflare) |
| GET | `/v1/me` | autenticado | principal (kind, role, workspace, scopes) |
| GET | `/v1/audit-logs` | publisher/admin | eventos de auditoria do workspace |
| GET | `/v1/executions` | humano | traces de resolução do workspace |
| POST | `/v1/executions/{traceId}` | service token `execution:report` | report de execução pelo app após resolve |
| GET/POST | `/v1/admin/members` | admin | listar/provisionar membros |
| POST | `/v1/admin/reconcile-latest` | admin | reparar projeção `is_latest` (`ai_asset_latest`) |
| GET/POST | `/v1/admin/service-tokens` | admin | listar/criar service token (segredo exibido uma vez) |
| DELETE | `/v1/admin/service-tokens/{id}` | admin | revogar service token |
| GET/POST | `/v1/webhooks` | admin/publisher (GET), admin (POST) | listar/criar destino HTTPS |
| DELETE | `/v1/webhooks/{id}` | admin | desativar destino |
| GET | `/v1/webhook-deliveries` | admin/publisher | status das entregas e retries |
| GET/POST | `/v1/{prompts\|skills}` | humano (viewer+ para GET; editor+ para POST) | catálogo (`updated_at DESC, id ASC`, `limit` 1..100) / criar com v1 |
| POST | `/v1/{prompts\|skills}/import` | editor/publisher/admin | importar versão por `content_digest` (idempotente; 201 cria, 200 deduplica) |
| GET/PATCH/DELETE | `/v1/{prompts\|skills}/{id_or_name}` | autorizado (PATCH editor+, DELETE publisher+) | detalhe / editar metadata / soft-delete (`archived`, 204) |
| GET/POST | `/v1/{prompts\|skills}/{id_or_name}/versions` | humano (POST editor+) | listar/criar imutável com CAS (`expected_latest_version`; dedup 200) |
| GET | `/v1/{prompts\|skills}/{id_or_name}/versions/{version}` | humano | snapshot específico (digest verificado) |
| POST | `/v1/{prompts\|skills}/{id_or_name}/versions/{version}/revoke` | publisher/admin | revogar versão (motivo obrigatório; terminal) |
| GET | `/v1/{prompts\|skills}/{id_or_name}/download?version=N\|alias=...` | humano ou service `asset:resolve` | `definition_json` canônico + headers `x-content-digest`, `x-version-id`, `x-stable-id`, `x-version`; revogada → 410 |
| GET | `/v1/{prompts\|skills}/{id_or_name}/export?version=N\|version_id=...\|alias=...` | humano ou service `asset:resolve` | payload determinístico de export (skill hidratada com `text_content` + `files`) |
| GET | `/v1/{prompts\|skills}/{id_or_name}/diff?from=1&to=2` | humano | diff estrutural |
| POST | `/v1/{prompts\|skills}/{id_or_name}/aliases/{alias}` | editor (staging) / publisher+ (production) | mover alias com CAS (`expected_revision`; `reason` obrigatório em production) |
| POST | `/v1/{prompts\|skills}/{id_or_name}/rollback` | publisher/admin | rollback de production para versão anterior |
| POST | `/v1/{prompts\|skills}/{id_or_name}/resolve` | humano ou service `asset:resolve` | conteúdo resolvido; skill hidratada e nunca executada |
| GET/POST | `/v1/{prompts\|skills}/{id_or_name}/test-cases` | humano (POST editor+) | listar/criar casos |
| POST | `/v1/{prompts\|skills}/{id_or_name}/test-cases/{testId}/run` | editor+ | executar test case contra uma versão |
| POST | `/v1/{prompts\|skills}/{id_or_name}/reviews` | editor+ | solicitar review |
| POST | `/v1/{prompts\|skills}/{id_or_name}/reviews/{reviewId}` | publisher/admin (autor diferente) | aprovar/rejeitar |
| POST | `/v1/{prompts\|skills}/{id_or_name}/playground` | editor+ | preview/LLM manual (skill → 422 `skill_execution_not_supported`) |

F3 sugere `skills/discover`; **adiado**, pois descoberta semântica/agente completo está fora do MVP de F1. Se houver descoberta simples futura, especificar versão e comportamento por ADR antes de construir.

## Escopos de service token

Valores reais aceitos por `POST /v1/admin/service-tokens` (default `["asset:resolve"]`):

- `asset:resolve` — resolve, download e export de assets com `sharing_scope=workspace` no workspace do token.
- `execution:report` — report em `POST /v1/executions/{traceId}` para traces do workspace do token.

Os nomes legados `resolve` e `executions:create` não existem no código e são rejeitados com 422 `validation_error`.

## Exemplos de payloads (UUIDs ilustrativos)

**Criar Prompt**
```json
{
  "name":"support-answer-style", "title":"Resposta de suporte",
  "sharing_scope":"private", "tags":["support"], "notes":"v1",
  "definition":{"content":"Olá {{customer_name}}. {{issue}}", "variables":[{"name":"customer_name","type":"string","required":true},{"name":"issue","type":"string","required":true}],"output_schema":null}
}
```
Resposta: `201 {"id":"<uuid>","stable_id":"<uuid>","type":"prompt","name":"support-answer-style","version":1,"version_id":"<uuid>","content_digest":"sha256:<hex>","definition_hash":"<hex>","deduplicated":false,"is_latest":true}`.

**Nova versão:** `POST .../versions` com `{"definition":{...},"notes":"Motivo claro", "expected_latest_version":1}`. Retorna `{stable_id,version:2,version_id,content_digest,definition_hash,deduplicated:false,is_latest:true}`; reenviar mesma definition retorna a versão existente com `deduplicated:true` (HTTP 200). Se base divergiu: `409 version_conflict`. `content_digest` opcional no body é validado contra o computado (`422 digest_mismatch`).

**Publicar:** `POST .../aliases/production` com `{"version":2,"expected_revision":0,"reason":"Testado e aprovado"}`. O primeiro movimento usa `expected_revision:0`. Resposta inclui `{asset_id,alias,version,revision,moved_at,reason}`. `reason` vazio em production → `422 reason_required`.

**Resolver:** `POST /v1/prompts/support-answer-style/resolve`:
```json
{"ref":{"alias":"production"},"variables":{"customer_name":"Ana","issue":"Seu pedido está em análise."},"caller_app":"internal-app","environment":"prod"}
```
Resposta:
```json
{"asset_id":"<uuid>","stable_id":"<uuid>","name":"support-answer-style","type":"prompt","requested_ref":"production","resolved_version":2,"version_id":"<uuid>","content_digest":"sha256:<hex>","definition_hash":"<hex>","rendered_content":"Olá Ana. Seu pedido está em análise.","trace_id":"<uuid>","definition":{...}}
```
Para Skill, `definition` é o pacote completo hidratado (`assets` com `text_content` lido do storage e `sha256` verificado), ferramentas declaradas **não são executadas**. Versão revogada → `410 version_revoked`; digest divergente → `409 digest_mismatch`.

**Download/Export:** `GET .../download?version=2` (ou `?alias=production`) devolve o `definition_json` canônico com headers `x-content-digest`, `x-version-id`, `x-stable-id`, `x-version`. `GET .../export?version=N|version_id=...|alias=...` devolve `{stable_id,type,name,title,description,sharing_scope,tags,version,version_id,content_digest,definition_hash,notes,definition,files}`; para skill o `definition` é hidratado e `files` lista `{filename,sha256,size_bytes,r2_key,mime}`.

**Import:** `POST /v1/skills/import` (ou `/v1/prompts/import`) com o payload do export. Idempotente por `definition_hash`/`content_digest`: replay devolve a versão existente com `deduplicated:true` (HTTP 200); asset novo cria asset + v1 (201); asset existente cria a próxima versão respeitando `expected_latest_version` (default: `latest_version` atual; divergente → `409 version_conflict`); digest declarado divergente → `422 digest_mismatch`.

**Reportar execução** (service token `execution:report`): `POST /v1/executions/{traceId}` com `{"status":"success","model":"model-name","latency_ms":340,"input_hash":"<sha256>","output_hash":"<sha256>"}`. O `traceId` vem do campo `trace_id` do resolve. Trace inexistente, de outro workspace ou já reportado → `404 execution_not_found`.

**Webhook:** corpo `{id,event,workspace_id,asset_id,type,name,alias,version,occurred_at}`; cabeçalhos `X-Registry-Event-Id`, `X-Registry-Timestamp`, `X-Registry-Signature: v1=<hex hmac sha256>`. Assinar `timestamp + '.' + rawBody`, proteger replay e idempotência no receptor.

## Superfície Hub (`/v1/hub/*`, CHG-005)

Rotas de **consumo pelo gateway `mcp-registry`** (DP-02: Hub Executor = `mcp-registry` + `skills-api`). Autenticadas como qualquer rota `/v1/*`; humano com papel ou service token com escopo `asset:resolve`; escopo por workspace. **Nenhuma rota executa skill ou ferramenta** — são catálogo, resolução e download.

| Método | Rota | Quem | Ação |
|---|---|---|---|
| GET | `/v1/hub/catalog?kind=prompt\|skill&limit=&cursor=` | humano ou service `asset:resolve` | listagem paginada determinística (`updated_at DESC, id ASC`) com `stable_id`, `name`, `type`, `latest_version`, `latest_version_id`, `latest_content_digest`, `aliases` (`staging`/`production` com versão+digest) e `revoked_versions` |
| GET | `/v1/hub/assets/{stableId}` | humano ou service `asset:resolve` | metadados + `versions` (`version_id`, `content_digest`, `is_latest`, `revoked`) + `aliases` |
| POST | `/v1/hub/resolve` | humano ou service `asset:resolve` | body `{stable_id, ref: {version?\|version_id?\|alias?}}` (XOR) → `stable_id`, `version`, `version_id`, `content_digest`, `definition_hash`, `definition` (skill hidratado), `trace_id` + headers `x-content-digest`, `x-version-id`, `x-stable-id`, `x-version` |
| GET | `/v1/hub/download/{stableId}?version=\|version_id=\|alias=` | humano ou service `asset:resolve` | bytes do `definition_json` canônico + headers de digest |

Semântica de erro idêntica ao resolve/download existente: versão revogada → `410 version_revoked`; digest divergente → `409 digest_mismatch`; cross-tenant ou asset ausente → `404 asset_not_found`; service token sem `asset:resolve` → `403 permission_denied`; `ref` sem exatamente um de `version`/`version_id`/`alias` → `422 validation_error`. `cursor` é opaco (base64url de `{u,i}`); `next_cursor` é `null` na última página. Schemas em `contracts/openapi.yaml` (`HubCatalog`, `HubAsset`, `HubResolveRequest`, `HubResolveResult`).

## Validação

- `name`: `^[a-z0-9]+(?:-[a-z0-9]+)*$`, 3–80 chars.
- Exatamente um de `ref.version` ou `ref.alias`; permitir `version=1` explicitamente. Em `download`/`export`, exatamente um de `version`, `version_id` ou `alias`.
- Render `{{identifier}}` somente; variável não declarada, tipo incorreto, falta required e JSON schema inválido -> `validation_error`.
- `alias` somente `staging|production`; version number >= 1.
- `reason` obrigatório para production/rollback.
- `limit` na listagem: inteiro 1..100 (default 30); fora do limite ou não numérico → `422 validation_error`.
- `status` e request context never client-authoritative.

## content_digest

`content_digest = "sha256:" + hex_minúsculo(sha256(canonical(definition_normalizado)))`. `canonical()` ordena chaves de objeto recursivamente e não usa espaços; arrays preservam a ordem. Para skills, `definition_normalizado` é o resultado de `normalizeSkill` (cada asset vira `{r2_key, sha256, size_bytes, is_executable}`; `text_content` não entra no digest). `definition_hash` é o hex sem prefixo. O conteúdo dos arquivos é verificado separadamente por `sha256` em `hydrateSkill` e contra `skill_files`.

## Códigos estáveis

`authentication_required`, `identity_not_provisioned`, `permission_denied`, `asset_not_found`, `version_not_found`, `alias_not_found`, `execution_not_found`, `test_case_not_found`, `review_not_found`, `validation_error`, `payload_too_large`, `origin_forbidden`, `version_conflict`, `alias_conflict`, `digest_mismatch`, `version_revoked`, `immutable_version`, `reason_required`, `test_required`, `review_required`, `self_approval_forbidden`, `secret_detected`, `idempotency_conflict`, `idempotency_in_progress`, `file_unavailable`, `webhook_key_unconfigured`, `webhook_key_invalid`, `skill_execution_not_supported`, `conflict`, `internal_error`. Não retornar payload secreto em `details`.

## Acesso na variante Cloudflare

Em produção, o hostname Worker deve ser protegido por **Cloudflare Access**. UI exige identidade humana verificada e RBAC D1. Integrações via REST exigem, quando Access protege API, **Access Service Auth no perímetro MAIS token bearer do Registry**, com `asset:resolve`/`execution:report` próprios; um substituto pelo outro é proibido. Continuam os mesmos payloads e erros do contrato original; `Authorization` bearer **não** é token administrador da Cloudflare. Detalhes em `05-auth-and-policy.md`.
