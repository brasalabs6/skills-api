# 15 — Padrões críticos de transação em D1 (implementação obrigatória)

## Por que não portar SQL Postgres cegamente

D1 é SQLite. As garantias da fonte (versões imutáveis, CAS, rollback, auditoria, outbox) **devem permanecer**, mas `FOR UPDATE`, row locks e RLS do Postgres não fazem parte do produto. `D1Database.batch()` roda statements em uma transação única e reverte todos em erro. Ver https://developers.cloudflare.com/d1/worker-api/d1-database/#batch .

## Criar versão vN sob corrida

```ts
const next = expectedLatest + 1;
const stmts = [
  db.prepare(`INSERT INTO version_write_guards(id, asset_id, expected_latest_version)
    VALUES(?,?,?)`).bind(opId, assetId, expectedLatest),
  db.prepare(`UPDATE ai_assets SET latest_version=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND latest_version=?`)
    .bind(next, assetId, expectedLatest),
  db.prepare(`INSERT INTO ai_asset_versions(id,asset_id,version,definition_json,definition_hash,notes,created_by,version_id,content_digest)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind(versionId,assetId,next,canonicalJson,hash,notes,actorId,versionId,digest),
  db.prepare(`DELETE FROM version_write_guards WHERE id=?`).bind(opId),
];
await db.batch(stmts); // Se precondição falhar, rollback no lote inteiro.
```

O trigger `version_guard` falha se `expectedLatest != actual` (`version_conflict`). O trigger `version_sequence` exige o guard para `version > 1`. O trigger `version_contract_insert` (migration `0002`) valida `version_id` e `content_digest = 'sha256:' || lower(definition_hash)` com hex minúsculo (`digest_invalid` → 422 `digest_mismatch`). O trigger `version_latest_projection` atualiza a projeção `ai_asset_latest`. O trigger `version_audit` insere audit e outbox na criação. Precisamos provar com concorrência de chamadas simultâneas que uma só vence e outra retorna 409; o erro `UNIQUE(asset_id,definition_hash)` deve levar a reconciliação de dedup por hash, não a vN extra.

`version_write_guards` tem apenas `(id, asset_id, expected_latest_version)` — não existe coluna `workspace_id`; o escopo de workspace é verificado no handler (`asset()`), não no guard.

## Mover alias de forma atômica

Operar `INSERT ... ON CONFLICT(asset_id,alias) DO UPDATE ...` com `alias_write_guards(id, asset_id, alias, expected_revision)`. O primeiro movimento usa `expected_revision=0`; os posteriores exigem a `revision` atual. O trigger `alias_guard` falha com `alias_conflict` se a revisão divergir. Triggers AFTER INSERT/UPDATE (`alias_audit_insert`/`alias_audit_update`) geram audit e outbox quando `alias=production`; ambos participantes da mesma transação. Se o guard falhar, o lote reverte inteiro, retorna 409 e nunca emite evento.

**AVISO obrigatório:** policy/read review/test deve ser revalidada **dentro da mesma transação** (triggers `policy_alias_insert`/`policy_alias_update` e `policy_alias_revoked_insert`/`policy_alias_revoked_update`) para impedir race do tipo teste marcado como obrigatório após pré-check e antes do commit. Edição de test case incrementa `case_revision` e invalida run anterior.

## Revogação de versão (migration `0002`)

`POST .../versions/{version}/revoke` insere em `ai_asset_version_revocations(version_id, asset_id, version, reason, revoked_by)` e audita `asset.version_revoked` no mesmo `batch`. Triggers `revocation_immutable_update`/`delete` bloqueiam mutação (`immutable_audit`). Triggers `policy_alias_revoked_insert`/`update` impedem publicar alias apontando versão revogada (`version_revoked`). Resolve/download de versão revogada → 410 `version_revoked`.

## Outbox/Queue

1. Publish write muda alias + trigger cria audit/outbox (atomicidade DB).
2. Após commit, `queue.send({event_id})` best effort para reduzir atraso. Falha de queue NÃO descarta outbox.
3. Cron `* * * * *` lista eventos ready e faz claim atômico `UPDATE ... SET lease_until = ? WHERE id=? AND (lease_until IS NULL OR lease_until < NOW) RETURNING ...`. Se falhar CAS outro worker ganhou.
4. Queue consumer recebe somente event ID, checa endpoint/delivery, assina body com segredo e manda `fetch` HTTPS; retries/backoff/DLQ visíveis. Para concorrência de 2 consumidores: claim lease no D1 por deliveryId, não enviar se claim já ativo.
5. Cliente pode receber duplicado se ACK de rede falhar; `X-Registry-Event-Id` estável, receptor deve deduplicar. Não existe 100% exactly-once nos webhooks.

## Alias resolve

Ler metadata + alias + versão numa leitura consistente do D1 primário; não usar KV para `production`. Se usar Sessions, escolher `first-primary` para operações críticas. Registrar `resolved_version` exata e hash antes de retornar; o evento de trace não deve alterar qual conteúdo foi resolvido.

## Anexos R2 e `skill_files`

O hash manifesto de R2 é armazenado junto à versão. Depois de escrever blob (fora da transação), verificá-lo. Se INSERT de D1 falhar, R2 pode manter objeto órfão, que será limpo por scanner de órfãos depois da janela de segurança. Nunca deletar objeto presente em qualquer snapshot de versão.

`skill_files(asset_id, version, filename, r2_key, sha256, size_bytes, mime)` é escrito no mesmo `batch` da versão e é lido/verificado em `resolve`, `download` e `export` (`verifySkillFiles` em `src/server/importexport.ts`): divergência entre a tabela e o `definition_json` → 409 `digest_mismatch`.

## Testes de integridade (G2)

- Dois POST simultâneos com `expected_latest_version=1` → exatamente uma v2 criada; outra 409 ou dedup sem nova versão.
- Dois publish concorrentes com `expected_revision=2` → um vence; outro 409; audit/outbox exatos por movimento vencedor.
- Trigger audit/outbox falha simulada → publicação revertida.
- Queue indisponível → publicação persiste, outbox cron envia posteriormente; nenhum evento perdido.
- Idempotency-Key repetida com payload diferente → 409; repetida idêntica → mesma resposta.
- R2 blob órfão → GC remove sem remover blobs ainda referenciados.
