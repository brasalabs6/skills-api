# Agent instructions

- This repository is PUBLIC. Never commit secrets, user emails, Access application audience values, private keys, service tokens or real Cloudflare resource identifiers (D1 IDs, account subdomains, resource names). Use placeholders and per-environment injection.
- **D-01 is REVOKED** by DP-02 (operator decision, 2026-12-15; `DECISOES-OPERADOR-2026-12-15.md`). The product runs with behavioral parity across two profiles behind explicit ports: **Cloudflare** (Worker + D1 + R2 + Queues + Workers AI + Access) and **Self-hosted A03** (Node LTS + Hono + PostgreSQL per Ramo 14; the R05 SQLite adapter is a documented stopgap until CHG-004). The product must run without Cloudflare and without any central Brasa service. See `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`.
- Every version is immutable, alias updates require CAS, publication requires RBAC and all required tests, critical events must append to audit and outbox transactionally.
- Validate: typecheck, unit tests, migration smoke, build, auth negative scenarios and API integration before release (`python3 scripts/brasa_verify.py --change CHG-001 --mode integrated`).
- Do not claim hosted AI agent execution: skills are reusable instructions and files; runtime resolve does not execute arbitrary tools.
- Keep staging and production isolated and never expose development bypass in deployed environment.
