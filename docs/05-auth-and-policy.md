# 05 — Segurança de acesso: identidade verificada + RBAC por workspace

**Separação fundamental:** a identidade (porta `IdentityProvider`: OIDC genérico, Cloudflare Access ou JWT HS256 local) autentica o humano (ou o serviço permitido na borda). O Registry autoriza cada ação, workspace, scope, ativo e alias com dados próprios no banco (`workspace_members`, `service_tokens`, `ai_assets`).

## Identidades humanas

- UI em hostname protegido pelo **Cloudflare Access** no perfil Cloudflare; no perfil self-hosted a identidade é um JWT HS256 local (`SELFHOSTED_JWT_SECRET`, `SELFHOSTED_JWT_ISSUER`, `SELFHOSTED_JWT_AUDIENCE`) ou qualquer OIDC local (Keycloak, Authentik), sem conta Cloudflare e sem serviço central Brasa. Permitir emails do time explicitamente, incluindo URL de preview. Nunca expor endpoints por hostname alternativo desprotegido.
- Obter a identidade **verificada** via porta `IdentityProvider` (`src/server/identity/`): `src/server/auth.ts` itera OIDC genérico → Access → HS256 local. Nunca aceitar `Cf-Access-Authenticated-User-Email` ou outro cabeçalho sem verificar procedência/assinatura.
- Vincular ID estável de usuário a identidade autenticada (`users.access_subject`). Provisionar `users` + `workspace_members` por admin (`POST /v1/admin/members`); o único auto-provisionamento é o bootstrap do primeiro admin via `BOOTSTRAP_ADMIN_EMAIL` com zero usuários. Emails não autorizados = 403 `identity_not_provisioned`; um segundo bootstrap (mesmo com o email permitido) também retorna 403 `identity_not_provisioned`.

## Identidade OIDC plugável (CHG-002 / Ramo 9)

A identidade canônica é a tupla `(issuer, subject)` — `email` nunca é autoridade. Ver `docs/adr/ADR-0002-identidade-oidc-plugavel.md`.

- **OIDC genérico** (`src/server/identity/oidc.ts`): habilitado por `OIDC_ISSUER` + `OIDC_AUDIENCE`; JWKS via discovery `/.well-known/openid-configuration` ou `OIDC_JWKS_URL` explícito; cache JWKS com TTL (`OIDC_JWKS_TTL_SECONDS`, default 300s); rate-limit por issuer para `kid` desconhecido (`OIDC_JWKS_RATE_LIMIT`, default 10 buscas/min; acima do limite → 401 sem fetch); `clockTolerance` default 30s e máximo 60s (`OIDC_CLOCK_TOLERANCE_SECONDS`); `exp`, `sub` e `email` obrigatórios; `iss` e `aud` validados; algoritmos permitidos `RS256`/`ES256`/`PS256` (rejeita `none` e `HS*`).
- **Cloudflare Access** (`src/server/identity/access.ts`): ativo quando `ACCESS_TEAM_DOMAIN` e `ACCESS_AUD` estão configurados; JWKS em `/cdn-cgi/access/certs`, mesmas regras de `exp`/`iss`/`aud`/skew.
- **Sessão local HS256** (`src/server/identity/local.ts`): `SELFHOSTED_JWT_SECRET`/`SELFHOSTED_JWT_ISSUER`/`SELFHOSTED_JWT_AUDIENCE`, **exigindo `exp`** (corrige o achado Low da R05).
- **Chave em `users.access_subject`:** Access e local HS256 mantêm o `sub` (compatível com dados existentes e `POST /v1/admin/members`); OIDC genérico usa `issuer|subject` para impedir colisão entre emissores distintos, sem migration destrutiva.
- **Bypass de desenvolvimento:** `LOCAL_DEV_KEY` só é aceito com `APP_ENV=local` **e** hostname `localhost` **e** chave não vazia **e** `PROFILE !== "cloudflare"`. Em ambiente implantado (`APP_ENV !== "local"`) nunca ativa (`x-local-dev-key` → 401).
- **Cross-workspace:** `x-workspace-id` apenas seleciona entre memberships do próprio usuário; workspace alheio → 401/404 sem vazar existência.
- App precisa de proteção CSRF em mutações com sessão do navegador: `Origin`/host allowlist (`assertSameOrigin` → 403 `origin_forbidden`), cookies SameSite e negação a CORS cross-origin. Access não substitui verificação RBAC.

## Consumo por aplicações e agentes

- **Service tokens do Registry:** valor aleatório forte com prefixo `reg_`, hash SHA-256 em `service_tokens`, escopos reais **`asset:resolve`** e **`execution:report`**, workspace restrito, expirável (`expires_at`), revogável (`DELETE /v1/admin/service-tokens/{id}`). Não usar token Cloudflare API com permissões da conta.
- `asset:resolve`: permite `resolve`, `download` e `export` de assets com `sharing_scope=workspace` no workspace do token (e listagem/detalhe visível). Assets `private` continuam invisíveis (404).
- `execution:report`: permite `POST /v1/executions/{traceId}` para traces `status='resolved'` do workspace do token.
- Cloudflare Access na frente da API aceita fluxo machine-to-machine via Service Auth **quando configurado**; separadamente o backend checa token do Registry. Para o MVP, mesmo hostname para UI e API, Access configurado para human login + serviços, com testes reais de integração via curl e app caller. Se complicar, criar Worker/hostname de API próprio ainda sob Cloudflare Access; não abrir UI anonimamente.
- Em toda rota `asset.read`, `asset.create_version`, `asset.publish`, workspace ID só serve de filtro, nunca de prova de autorização. Negar acesso cross-workspace em todas as relações (404 sem vazamento).

## Compartilhamento

- `private`: criador, owner e Admin do workspace. Não expor a tokens de serviço.
- `workspace`: membros ativos autorizados no workspace; service token resolve/download/export somente quando com escopo `asset:resolve` e asset compartilhado.
- `archived/deleted`: bloqueio de resolução nova; histórico preservado para owner/admin.

## RBAC

| Ação | Viewer | Editor | Publisher | Admin | service token |
|---|---|---|---|---|---|
| Ler asset visível (`GET` catálogo/detalhe/versões) | sim | sim | sim | sim | com `asset:resolve` se workspace |
| Criar Prompt/Skill / nova versão / importar | não | sim (visível) | sim (visível) | sim | não |
| Metadata (`PATCH`) | não | sim (visível) | sim (visível) | sim | não |
| Soft delete (`DELETE`) | não | não | sim | sim | não |
| Publicar `staging` | não | sim (visível) | sim | sim | não |
| Publicar `production` e rollback | não | não | sim | sim | não |
| Revogar versão | não | não | sim | sim | não |
| Aprovar revisão (se habilitada) | não | não | sim (autor diferente) | sim (autor diferente) | não |
| Resolve/download/export | humano visível | humano visível | humano visível | humano visível | com `asset:resolve` se workspace |
| Admin members/service tokens/webhooks | não | não | não | sim | não |
| Ver auditoria completa (`GET /v1/audit-logs`) | não | não | sim | sim | não |
| Reportar execução (`POST /v1/executions/{traceId}`) | não | não | não | não | com `execution:report` |

**Policy:** `production` exige motivo + publisher/admin + testes obrigatórios atuais verdes + aprovação se `workspace.require_review=1`; aprovação não pode ser feita pelo autor da versão (`403 self_approval_forbidden`). Rollback exige mesmo RBAC e motivo. Triggers/guards transacionais (`policy_alias_*`, `alias_write_guards`, `version_write_guards`, `policy_alias_revoked_*`) impedem corrida entre checagem e escrita.

## Casos negativos essenciais

1. Acesso a UUID/slug de outro workspace retorna 404 sem vazar dados.
2. `private` inacessível por outro membro do mesmo workspace e por service token.
3. Viewer/Editor não publica `production` via API, mesmo que UI esconda botão.
4. Token do Registry revogado rejeitado imediatamente, sem cache da revogação.
5. Ambiente de preview não compartilha tokens R2/D1/Queue/Access de prod.
6. Headers forjados de identity e Origin cross-site não autorizam mutação.
7. Service Auth no perímetro e bearer token Registry NÃO equivalem a Admin.
8. Escopos legados `resolve`/`executions:create` são rejeitados com `422 validation_error` na criação do token.
