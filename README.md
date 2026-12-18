# Prompt & Skill Registry

Versioned Prompt and Skill registry with behavioral parity across two deployment profiles:

- **Cloudflare profile:** Worker + D1 + R2 + Queues + Workers AI + Access (`wrangler.jsonc`, `src/worker.ts`).
- **Self-hosted A03 profile:** Node LTS + Hono (`apps/selfhosted/main.ts`, `src/selfhosted/*`), bootable with **no Cloudflare account** and no central Brasa service. Persistence currently uses the SQLite adapter (`SqliteD1`) as a documented stopgap until CHG-004 brings PostgreSQL (Ramo 14).

D-01 ("100% Cloudflare") is **REVOKED** by DP-02 (2026-12-15). See `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`.

## Status

The GitHub repository is PUBLIC: **never commit real secrets, tokens, emails or live Cloudflare resource identifiers** (`wrangler.jsonc` uses synthetic placeholders; real IDs are injected per environment).

R05 consolidated: immutable versioning (`version_id`, `content_digest`, `ai_asset_latest` projection, revocation), download with digest verification, HTTP idempotency, `/readyz`, and a bootable self-hosted profile with real E2E coverage.

Known debts (tracked in `docs/12-decisions-risks.md`):

- OpenAPI drift (`contracts/openapi.yaml`) → CHG-003.
- SQLite → PostgreSQL in the self-hosted profile → CHG-004.
- Pluggable OIDC identity (HS256 local JWT is a stopgap) → CHG-002.

## Install

Requires Node 22+ (Node 24 recommended for running `.ts` entrypoints directly) and Python 3 for the SQLite smoke test.

```sh
npm ci
```

## Commands

| Command | Purpose |
|---|---|
| `npm run verify` | typecheck + unit tests + build + SQLite schema smoke + local D1 migrations |
| `npm test` | full Vitest suite |
| `npm run test:negative` | adversarial/negative suite (`tests/negative.test.ts`) |
| `npm run test:e2e` | real self-hosted E2E (`tests/r05-skills-e2e.test.ts`) |
| `npm run build` | Vite production build (`dist/`) |
| `npm run start` | boot the self-hosted server (`node apps/selfhosted/main.ts`) |
| `npm run healthcheck` | GET `/healthz` and `/readyz`; exit 0 only when both are 200 |
| `npm run migrate` | apply SQLite migrations to `SKILLS_DB_PATH` (default `data/skills.sqlite`) |
| `npm run db:migrate:local` | apply D1 migrations locally (`wrangler d1 migrations apply DB --local`) |
| `npm run dev` | Vite dev server (Cloudflare profile) |
| `npm run deploy` | build and deploy the Worker (Cloudflare profile; requires authorization) |

Integrated verification runner:

```sh
python3 scripts/brasa_verify.py --change CHG-001 --mode integrated
```

## Self-hosted profile (no Cloudflare account)

```sh
export SELFHOSTED_JWT_SECRET="<at-least-32-bytes-local-secret>"
export SELFHOSTED_JWT_ISSUER="skills-api-selfhosted"
export SELFHOSTED_JWT_AUDIENCE="skills-api"
export SKILLS_DB_PATH="data/skills.sqlite"
export SKILLS_ASSETS_DIR="data/assets"
export PORT=8787
export HOST=127.0.0.1
npm run start
```

In another shell:

```sh
npm run healthcheck
```

`/healthz` reports liveness; `/readyz` reports database, storage and migration checks. Without `SELFHOSTED_JWT_SECRET`, `/v1/*` rejects every request with 401 `authentication_required` while `/healthz` stays 200. The first authenticated identity matching `BOOTSTRAP_ADMIN_EMAIL` provisions the initial admin once; all other members are added explicitly by an admin. See `.env.example` for the full variable list of both profiles.

## Cloudflare profile

1. Create D1/R2/Queue resources per environment and inject their real IDs into the deployment configuration (never commit them; `wrangler.jsonc` holds placeholders only).
2. Run `npm run db:migrate:local` for local D1.
3. Configure Cloudflare Access and set `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`, `WEBHOOK_ENCRYPTION_KEY` and `BOOTSTRAP_ADMIN_EMAIL` as Wrangler secrets in deployed environments.
4. Run `npm run dev` or `npm test`.

No password login. Access validates identities; API clients need a Registry service token (`reg_*`) in addition to Access service authorization.

See `docs/` and `contracts/` for architecture and runtime contracts.
