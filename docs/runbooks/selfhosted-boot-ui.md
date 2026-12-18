# Runbook — Boot self-hosted com UI e superfície Hub (CHG-005)

Procedimento operacional do perfil self-hosted A03 com a UI React servida pelo
próprio processo Node (`apps/selfhosted/main.ts`) no mesmo hostname/porta da API,
e da superfície de consumo `/v1/hub/*` usada pelo gateway `mcp-registry`.

## 1. Build e boot

```sh
npm ci
npm run build          # gera dist/client (UI) e dist/skills_api (Worker)
SKILLS_DB_PATH=data/skills.sqlite SKILLS_ASSETS_DIR=data/assets \
SELFHOSTED_JWT_SECRET=<secret-local> BOOTSTRAP_ADMIN_EMAIL=admin@example.test \
npm run start
```

- `dist/client` é o default; `SKILLS_UI_DIR` sobrescreve o diretório da UI.
- Sem `dist/client` (UI não buildada) o processo **não quebra**: `/` e rotas SPA
  respondem `503` com `{"error":{"code":"ui_not_built"}}` e `/readyz` reporta
  `checks.ui: "missing"` com HTTP 503; a API `/v1/*` continua respondendo.
- Rotas servidas pela UI: `/` → `index.html`; assets estáticos (`/assets/*`,
  `/index.html`, `/styles.css`) com `content-type` correto; rotas SPA sem
  extensão (`/prompts`, `/skills`, ...) → fallback `index.html`.
- Nunca interceptadas pela UI: `/v1/*`, `/healthz`, `/readyz`, `/mcp`.

## 2. Readiness por perfil

`GET /readyz` retorna `200` (`status: "ready"`) ou `503` (`status: "not_ready"`):

| Campo | Self-hosted | Cloudflare |
|---|---|---|
| `profile` | `selfhosted` | `cloudflare` |
| `checks.database` | `ok` / `unavailable` (SQLite ou PostgreSQL) | `ok` / `unavailable` (D1) |
| `checks.storage` | `ok` / `unavailable` (FS bucket) | `ok` / `unavailable` (R2) |
| `checks.migrations` | contagem em `schema_migrations` | contagem em `schema_migrations` |
| `checks.ui` | `ok` / `missing` | `n/a` |

Nenhuma dependência Cloudflare (Access, D1, R2, Queues, Workers AI) é exigida
no boot self-hosted. `GET /healthz` permanece liveness puro.

## 3. Superfície Hub (`/v1/hub/*`)

Consumo pelo gateway `mcp-registry` (DP-02). Autenticação: humano com papel ou
service token `reg_...` com escopo `asset:resolve`; isolamento por workspace.
Nenhuma rota executa skill/ferramenta.

```sh
# catálogo paginado (updated_at DESC, id ASC)
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/hub/catalog?kind=prompt&limit=30"

# metadados + versões + aliases
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/hub/assets/$STABLE_ID"

# resolve por alias com headers de digest
curl -i -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"stable_id":"'$STABLE_ID'","ref":{"alias":"production"}}' \
  "$BASE/v1/hub/resolve"

# download dos bytes canônicos por version_id
curl -i -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/hub/download/$STABLE_ID?version_id=$VERSION_ID"
```

Headers de digest em resolve/download: `x-content-digest` (`sha256:<hex>`),
`x-version-id`, `x-stable-id`, `x-version`. Erros: revogada → `410
version_revoked`; digest divergente → `409 digest_mismatch`; cross-tenant → `404
asset_not_found`; token sem `asset:resolve` → `403 permission_denied`.

## 4. Verificação

```sh
python3 tests/acceptance/chg-005/run_oracles.py
python3 tests/acceptance/chg-005/mutants.py
npx vitest run tests/boot-ui-hub.test.ts
python3 scripts/brasa_verify.py --change CHG-005 --mode integrated
```

## 5. Rollback de versão publicado

`POST /v1/prompts/{id}/rollback` (ou `/v1/skills/{id}/rollback`) move o alias
`production` para versão anterior com CAS (`expected_revision`) e motivo; o
gateway passa a resolver a versão anterior no próximo `/v1/hub/resolve` por
alias. Restart do processo preserva versões, aliases, revogações e audit
(SQLite em `SKILLS_DB_PATH` ou PostgreSQL em `DATABASE_URL`).
