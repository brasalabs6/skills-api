# 16 — O que mudou dos PDFs para Cloudflare (histórico; D-01 REVOGADA por DP-02)

> **Nota de vigência:** D-01 (perfil único Cloudflare) foi **REVOGADA** por DP-02 (2026-12-15). A tabela abaixo registra o desvio histórico do perfil Cloudflare; o perfil Self-hosted A03 (Node LTS + Hono + PostgreSQL, Ramo 14) restaura o PostgreSQL como alvo do self-hosted (CHG-004), com SQLite da R05 como stopgap. Ver `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`.

| Requisito dos PDFs | Implementação MVP Cloudflare | Natureza |
|---|---|---|
| Postgres / JSONB | D1 SQLite + JSON TEXT validado (perfil Cloudflare); PostgreSQL no perfil Self-hosted A03 (CHG-004) | **Desvio tecnológico histórico** do perfil Cloudflare (D-01 revogada por DP-02); sem mudança funcional pretendida |
| API REST + Studio | Worker React Router + REST /v1 | proposta técnica |
| Auth por organização/workspace | Access + RBAC D1 + Registry service tokens | proposta técnica |
| Aliases versionados consistentes | D1 primary + CAS/`batch`/triggers, sem KV para alias | adaptação técnica necessária |
| Audit append-only/outbox | SQLite triggers, D1 batch, Cron/Queues/DLQ | preservação do requisito |
| Arquivos Skill limitados | R2 privado SHA256, manifest no snapshot D1 | ampliação infra sem mudar limite |
| Playground | Workers AI, execução humana, allowlist e orçamento | escolha Cloudflare para modelo |
| Traces por versão exata | D1 com JSON/hashes e authz | preservação do requisito |
| Execução hospedada de agentes | **fora do MVP** | permanece fora do escopo original |
| Marketplace, MCP completo, canary, semver | **fora do MVP** | permanece conforme PRD |

**Importante:** os documentos F1/F2/F3 foram escritos para PostgreSQL e propunham escalabilidade empresarial. Esta variante escolhe D1 por decisão posterior do usuário; qualquer divergência implementacional deve ser documentada aqui e validada com os mesmos critérios de aceite, nunca atribuída às fontes como se elas tivessem especificado D1.