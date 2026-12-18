# Roadmap de prontidão — skills-api

**Perfil:** Serviço de distribuição de skills. Este índice não substitui o catálogo dos Goals e Changes nem o estado de execução. Preserve seus IDs, histórico e responsáveis. Se existir roadmap detalhado abaixo, mantenha nele o checklist completo da engenharia; esta página registra os marcos de adoção e usa links para evitar duas fontes de verdade.

**Fontes existentes:** `docs/17-deployment-runbook.md`, `docs/14-cloudflare-deployment.md`, `docs/PLANO-GERAL.md`.  
**Estado operacional:** [PRODUCTION.md](PRODUCTION.md) · **Como validar/publicar:** [DEPLOY.md](DEPLOY.md)

## Implementado ou comprovado
- MVP integrado; CI local verde não comprova deploy. Documentação registra infraestrutura dev/placeholder, não produção.
- O que aparece apenas em PR, piloto, execução local ou ambiente não atestado continua com esse rótulo; não promovido.

## Pendências
- [ ] **Alinhamento do candidato:** Provar ambiente além de dev; migrar com evidência; integração com Registry e aprovação de lançamento.
- [ ] **Responsável e escopo:** indicar IDs dos Goals/Changes, dono nominal, pré-condições, revisão e destino de homologação.
- [ ] **Teste discriminante:** Validar busca/resolução e autorização em ambiente protegido; migrar, confirmar compatibilidade e smoke com um consumidor sem expor dados temporários.
- [ ] **Recuperação:** Preservar snapshot e versão do catálogo, ensaiar reversão e confirmar leitura após recuperação; não reusar tag ou artefato revogado.
- [ ] **Promoção e comprovante:** autorização, artefato imutável, versão corrente e smoke datado no mesmo alvo. Anexar evidências antes de fechar.

Para cada item que mudar, preserve: ID, estado, dono, dependência, revisão ambiente/canal, resultado esperado, prova e próxima ação. Um PR fechado sem merge continua cancelado ou substituído, não integrado.
