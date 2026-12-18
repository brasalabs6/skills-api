# ADR-0001 — Paridade Cloudflare + Self-hosted A03

- **Status:** ACEITA (decisão do proprietário, 2026-12-15, DP-02)
- **Data:** 2026-12-15
- **Fonte:** `DECISOES-OPERADOR-2026-12-15.md` (DP-02, Ramo 9, Ramo 11, Ramo 14)
- **Changes relacionadas:** CHG-001 (revogação documental + higiene), CHG-002 (identidade OIDC plugável), CHG-003 (contrato OpenAPI), CHG-004 (porta `Store` + PostgreSQL)

## Contexto

A decisão D-01 (2026-10-09) obrigava o `skills-api` a rodar somente na Cloudflare (Workers, D1, R2, Workers AI, Access, Queues, Cron) e proibia PostgreSQL. Em 2026-12-15 o proprietário revogou D-01 por DP-02: o Hub Executor é a dupla `mcp-registry` + `skills-api`, e o `skills-api` deve oferecer paridade comportamental entre a nuvem Cloudflare e o perfil **Self-hosted full (A03)** atrás de portas, conforme `ARQUITETURA-MODULAR.md` e o Ramo 14 (Node LTS + Hono + PostgreSQL como padrão self-hosted).

## Decisão

1. **D-01 está REVOGADA** por DP-02. Nenhum documento canônico trata "100% Cloudflare" como obrigação.
2. O produto tem **dois perfis com paridade comportamental** atrás de portas explícitas:
   - **Cloudflare:** Worker + D1 + R2 + Queues + Workers AI + Access (`src/worker.ts`, `wrangler.jsonc`).
   - **Self-hosted A03:** Node LTS + Hono (`apps/selfhosted/main.ts`), persistência em PostgreSQL conforme Ramo 14. O adaptador SQLite da R05 (`SqliteD1`) é **stopgap documentado** até CHG-004.
3. O perfil self-hosted roda **sem conta Cloudflare** e **sem serviço central Brasa**.
4. Ambos os perfis compartilham o mesmo app Hono, as mesmas migrations e os mesmos invariantes (imutabilidade, CAS, RBAC, audit/outbox transacional, digest `sha256:<hex>`).
5. Identidade: Cloudflare Access + service tokens no perfil Cloudflare; JWT HS256 local (`SELFHOSTED_JWT_*`) como stopgap no self-hosted, substituído por OIDC plugável em CHG-002 (Ramo 9).

## Consequências

- Positivas: soberania de implantação (A03), sem dependência obrigatória de conta Cloudflare; um único domínio de código testado nos dois perfis; caminho claro para PostgreSQL (CHG-004) e OIDC (CHG-002).
- Negativas/custos: dois perfis a validar em CI; dívidas explícitas (SQLite stopgap, HS256 stopgap, outbox no-op no self-hosted, playground AI indisponível no self-hosted); `wrangler.jsonc` precisa de placeholders por ambiente porque o repositório é público.
- Riscos mitigados: vazamento de identificadores reais (placeholders + scan executável), regressão documental (oráculo de docs no `brasa_verify`).

## Referências

- `DECISOES-OPERADOR-2026-12-15.md` — DP-02, Ramo 9, Ramo 11, Ramo 14
- `docs/02-architecture.md` — arquitetura de dois perfis
- `docs/12-decisions-risks.md` — dívidas mapeadas por Change
- `CHG-001`, `CHG-002`, `CHG-003`, `CHG-004`
