# ADR-0002 — Identidade OIDC plugável `(issuer, subject)`

- **Status:** ACEITA (decisão do proprietário, 2026-12-15, Ramo 9; implementada em CHG-002)
- **Data:** 2026-12-18
- **Fonte:** `DECISOES-OPERADOR-2026-12-15.md` (Ramo 9, DP-02), `ROADMAP.md` CHG-002
- **Changes relacionadas:** CHG-002 (implementação), CHG-001 (paridade de perfis), CHG-005 (superfície Hub)

## Contexto

A R05 entregou autenticação humana com dois caminhos acoplados ao perfil: Cloudflare Access (JWKS remoto) no perfil Cloudflare e um JWT HS256 local (`SELFHOSTED_JWT_*`) como stopgap no self-hosted. O Ramo 9 exige um provedor OIDC plugável com identidade canônica `(issuer, subject)`: na nuvem um SSO OIDC compartilhado, e no self-hosted qualquer OIDC local (Keycloak, Authentik) ou sessão própria, sem servidor central Brasa. A revisão R05 também apontou que o JWT self-hosted não exigia `exp` (achado Low) e que o bypass de desenvolvimento `LOCAL_DEV_KEY` precisava de trava explícita.

## Decisão

1. **Porta `IdentityProvider`** em `src/server/identity/types.ts`:
   `verify(token, env): Promise<{issuer, subject, email, claims} | null>`. A identidade canônica é a tupla `(issuer, subject)`; `email` nunca é autoridade de autenticação.
2. **Adaptadores** em `src/server/identity/`:
   - `oidc.ts` — OIDC genérico: discovery `/.well-known/openid-configuration` a partir de `OIDC_ISSUER` ou `OIDC_JWKS_URL` explícito; `OIDC_AUDIENCE` obrigatório; JWKS com cache TTL (`OIDC_JWKS_TTL_SECONDS`, default 300s); rate-limit por `issuer` para `kid` desconhecido (`OIDC_JWKS_RATE_LIMIT`, default 10 buscas/min; acima do limite → 401 sem fetch); `clockTolerance` default 30s e máximo 60s (`OIDC_CLOCK_TOLERANCE_SECONDS`); `exp`, `sub` e `email` obrigatórios; `iss` e `aud` validados; algoritmos permitidos `RS256`/`ES256`/`PS256` (rejeita `none` e `HS*`).
   - `access.ts` — Cloudflare Access opcional no perfil Cloudflare: JWKS em `/cdn-cgi/access/certs` com `ACCESS_TEAM_DOMAIN` e `ACCESS_AUD`, mesmas regras de `exp`/`iss`/`aud`/skew.
   - `local.ts` — sessão própria local HS256 (`SELFHOSTED_JWT_SECRET`, `SELFHOSTED_JWT_ISSUER`, `SELFHOSTED_JWT_AUDIENCE`) **exigindo `exp`** (corrige o achado Low da R05).
3. **Ordem de verificação** em `src/server/auth.ts`: OIDC genérico → Access → local HS256. O primeiro provedor configurado que validar o token define a identidade.
4. **Chave em `users.access_subject`:** para Access e local HS256 mantém-se o `sub` (compatível com linhas existentes e com `POST /v1/admin/members`); para OIDC genérico usa-se `issuer|subject`, evitando colisão entre emissores distintos sem migration destrutiva.
5. **Bypass de desenvolvimento:** `LOCAL_DEV_KEY` só é aceito quando `APP_ENV=local` **e** hostname `localhost` **e** `LOCAL_DEV_KEY` não vazio **e** `PROFILE !== "cloudflare"`. Em qualquer ambiente implantado (`APP_ENV !== "local"`) nunca ativa.
6. **Bootstrap único:** mantém-se a regra de apenas `BOOTSTRAP_ADMIN_EMAIL` com zero usuários; qualquer outro caso → 403 `identity_not_provisioned`.
7. **Service tokens:** `reg_` com hash SHA-256, escopos `asset:resolve` e `execution:report`, expiração e revogação, no mesmo caminho de auth dos dois perfis.
8. **Cross-workspace:** `x-workspace-id` apenas seleciona entre memberships do próprio usuário; workspace alheio → 401 (não vaza existência).

## Consequências

- Positivas: self-hosted aceita qualquer OIDC local ou sessão própria sem Cloudflare e sem serviço central Brasa; perfil Cloudflare preservado (Access continua opcional); `exp` obrigatório em todos os adaptadores; JWKS com TTL e rate-limit por `kid`; bypass de dev fail-closed em produção.
- Negativas/custos: `users.access_subject` tem dois formatos (`sub` para Access/local, `issuer|subject` para OIDC genérico) — documentado em `docs/05-auth-and-policy.md`; `sub` e `email` são obrigatórios em todos os adaptadores.
- Riscos mitigados: `alg:none`/HS256 forjado, `kid` desconhecido em rajada, skew acima do máximo, token sem `exp`, email sem `sub` autenticado, bypass de dev em ambiente implantado, bootstrap de segundo admin, cross-workspace via `x-workspace-id`.

## Referências

- `src/server/identity/types.ts`, `oidc.ts`, `access.ts`, `local.ts`, `verify.ts`, `jwks.ts`
- `src/server/auth.ts`
- `docs/05-auth-and-policy.md`
- `tests/identity.test.ts`, `tests/acceptance/chg-002/`
