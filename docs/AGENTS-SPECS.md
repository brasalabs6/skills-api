# Instruções permanentes para agentes neste repositório

O repositório é **uma especificação até a implementação começar**. Não confundir blueprint com código existente/testado. Tratar os 3 PDFs citados no README como fontes da intenção do produto e as decisões em `docs/12-decisions-risks.md` como propostas de engenharia até aprovadas.

## Protocolo obrigatório
1. Antes de modificar código, ler README, PRD, arquitetura, API, segurança, roadmap, DoD, decisões e mudanças recentes. Confirmar estado real de arquivos, CI, migrations e deploy.
2. Construir modelo objetivo → entregável → épico → tarefa → dependências → gate → cenário alternativo. Se surgir conflito, documentar ADR e levantar gate, nunca inventar decisão.
3. Cada PR deve corresponder a tarefa `REG-###`, manter o escopo mínimo funcional, incluir testes relevantes e atualizar contrato, migração, docs e riscos na mesma alteração quando necessário.
4. Código server-side autoriza **todas** as ações (não confiar em botões escondidos), filtra sempre por workspace e escopo; nunca aceitar workspace do header como prova de pertencimento.
5. Nunca atualizar conteúdo de `ai_asset_versions`; criar nova versão ou deduplicar por hash. Alias muda transacionalmente com audit e outbox; protegê-lo contra corrida.
6. Não logar bearer tokens, secrets, conteúdo sensível do usuário, entradas/saídas de LLM no modo padrão. Logs estruturados com request_id/trace_id.
7. **Sem execução de scripts anexados**; sem comandos shell disparados pelo conteúdo de Skill; sem interpolação de template por JavaScript arbitrário.
8. Não colocar segredos no repositório, nem credenciais padrão/de demonstração utilizáveis. Arquivo `.env.example` sem valores secretos.
9. Não implementar features futuras disfarçadas de requisitos MVP: marketplace, MCP completo, LLM-as-judge, agente autônomo, semver, canary automático.
10. Sem push/merge/deploy/publicação sem autorização explícita na sessão de execução.

## Gates de qualidade
- Unit/integration/E2E para fluxos mudados; build, lint, typecheck e `git diff --check` verdes.
- Migrations forward-only; teste de fresh DB, upgrade e rollback **operacional** via backup/forward fix.
- Contrato REST e códigos de erro atualizados; autorização e cross-tenant negativo cobertos.
- Documentar quais testes foram realmente executados e o que permanece não verificado.

## Estados de tarefas
Usar `READY`, `ACTIVE`, `BLOCKED`, `WAITING_DECISION`, `WAITING_EXTERNAL`, `DONE`, `DEFERRED`, `SUPERSEDED` e IDs estáveis `REG-###`. Não marcar DONE somente por ter criado arquivos: verificar DoD e evidência.

## Decisão de arquitetura (histórico: D-01 REVOGADA por DP-02 em 2026-12-15)

A decisão histórica de 2026-10-09 (D-01, perfil único Cloudflare) está **REVOGADA** por DP-02 (`DECISOES-OPERADOR-2026-12-15.md`). Vigora a paridade comportamental entre dois perfis atrás de portas: **Cloudflare** (Worker + D1 + R2 + Access + Workers AI + Queues/Cron) e **Self-hosted A03** (Node LTS + Hono + PostgreSQL, Ramo 14; SQLite da R05 é stopgap até CHG-004). Ver `docs/adr/ADR-0001-paridade-cloudflare-selfhosted.md`. Consultar `docs/15-d1-transactions.md` antes de escrever serviços de versão/alias e `docs/14-cloudflare-deployment.md` antes de tocar recursos reais. `wrangler.jsonc` tem placeholders por ambiente e não autoriza deploy. Preservar referências de fonte (`sources/`) e aceites.