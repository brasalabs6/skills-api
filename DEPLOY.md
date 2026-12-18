# Deploy e release — skills-api

**Perfil:** Serviço de distribuição de skills. **Próxima promoção: pendente.** Este documento é o ponto de entrada para execução: se já houver runbook abaixo, use a revisão correspondente ao candidato. Não copie configs de produção, não inclua valores de segredos e não trate este checklist como autorização para publicar.

**Runbooks e contratos de origem:** `docs/17-deployment-runbook.md`, `docs/14-cloudflare-deployment.md`, `docs/PLANO-GERAL.md`.

## 1. Preparação
1. Abra o Change de promoção/release com dono, alvo, SHA completo, digest, impacto e link do runbook. Separe build, staging/homologação, produção/canal estável e verificação.
2. Confirmar pipeline autorizado, ambientes dev/staging/prod isolados e migração de dados. Conferir versão do catálogo e política de acesso.
3. Registre a revisão ativa e a última revisão anterior recuperável. Confirme acesso, capacidade, origem do bundle, compatibilidade com clientes/dados, backups e condição de parada. Se não houver comando confiável de deploy para o ambiente, o gate está **pendente**; não improvise um comando nem publique a partir de um arquivo explicativo.

## 2. Homologação e critérios de aceite
1. Validar busca/resolução e autorização em ambiente protegido; migrar, confirmar compatibilidade e smoke com um consumidor sem expor dados temporários.
2. Prove o resultado esperado com o artefato de fato instalado/servido, na mesma revisão e ambiente. Guarde um caso negativo que detectaria deploy incompleto ou incompatibilidade. Não use CI local ou ambiente simulado como se fosse produção.
3. Só promova depois de autorização aplicável. Registre o comando/workflow efetivo, SHA, ambiente e saúde pós-promoção. Para pacotes e CLIs, a promoção é mover o artefato verificado para o canal estável; não invente um serviço web.

## 3. Reversão, recuperação e parada
- Preservar snapshot e versão do catálogo, ensaiar reversão e confirmar leitura após recuperação; não reusar tag ou artefato revogado.
- Pare se revisão, digest, ambiente, backup, auth ou teste divergirem do candidato. Capture o erro e próximo responsável; não execute novamente às cegas. Se o estado novo não pode ser lido pela versão anterior, pare até existir plano verificável de restore ou roll-forward.
- Atualize [PRODUCTION.md](PRODUCTION.md) com o que ocorreu, inclusive canário parcial, rollback e prova que faltou. Atualize no [roadmap](ROADMAP.md) somente o que o recibo comprovar.
