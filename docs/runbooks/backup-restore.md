# Runbook — Backup e restore do perfil self-hosted (CHG-004)

Procedimento operacional para os dois backends de persistência do perfil self-hosted:
**SQLite/FS** (stopgap local-first da R05, preservado) e **PostgreSQL/FS** (padrão A03, Ramo 14).

O backup é composto por:

- **Banco:** cópia consistente (`VACUUM INTO` para SQLite; export lógico tabela a tabela para PostgreSQL).
- **Assets:** diretório `SKILLS_ASSETS_DIR` (bucket de filesystem).
- **Manifesto:** `manifest.json` com SHA-256 e tamanho de cada arquivo, contagem de linhas por tabela e a lista de versões (`asset_id`, `version`, `version_id`, `content_digest`). `manifest.sha256` fixa o digest do próprio manifesto.

O restore recusa destino não-vazio, valida o checksum do manifesto e de cada arquivo, restaura em transação e executa o smoke pós-restore (contagem de versões, `version_id`, `content_digest` e `sha256(definition_json)`).

## Pré-requisitos

- Node LTS com `node:sqlite` (Node 22+; validado em Node 24).
- Dependências instaladas por lockfile: `npm ci`.
- Para PostgreSQL: `DATABASE_URL` do banco alvo (nunca commitar credenciais; repositório é público).
- Para SQLite: `SKILLS_DB_PATH` (default `data/skills.sqlite`) e `SKILLS_ASSETS_DIR` (default `data/assets`).

## 1. Backup — SQLite/FS

```sh
SKILLS_DB_PATH=data/skills.sqlite \
SKILLS_ASSETS_DIR=data/assets \
node scripts/backup-selfhosted.ts --store sqlite --db data/skills.sqlite --assets data/assets --out /var/backups/skills-api/$(date -u +%Y%m%dT%H%M%SZ)
```

Critérios de verificação:

- Saída JSON `{"event":"backup.completed","store":"sqlite",...}` e exit 0.
- `manifest.json` e `manifest.sha256` presentes; `database.sqlite` e `assets/` listados em `files`.
- `versions` contém todas as versões do catálogo com `content_digest` no formato `sha256:<64 hex>`.

## 2. Backup — PostgreSQL/FS

```sh
DATABASE_URL="postgresql://<user>:<password>@<host>:<port>/<db>" \
SKILLS_ASSETS_DIR=data/assets \
node scripts/backup-selfhosted.ts --store postgres --assets data/assets --out /var/backups/skills-api/$(date -u +%Y%m%dT%H%M%SZ)
```

Critérios de verificação:

- Saída JSON `{"event":"backup.completed","store":"postgres",...}` e exit 0.
- `database.json` contém todas as tabelas do schema `public` (exceto o ledger `schema_migrations`), e `manifest.json` registra `counts` por tabela.
- Falha de leitura de qualquer tabela ou arquivo de asset aborta o comando com exit ≠ 0 sem gravar manifesto válido (o diretório de destino permanece incompleto e não deve ser promovido).

## 3. Restore — SQLite/FS (destino vazio)

```sh
node scripts/restore-selfhosted.ts \
  --from /var/backups/skills-api/<timestamp> \
  --store sqlite \
  --db /var/lib/skills-api/skills.sqlite \
  --assets /var/lib/skills-api/assets
```

## 4. Restore — PostgreSQL/FS (banco vazio)

Crie um banco vazio (sem tabelas) antes do restore; o script aplica `migrations/postgres/` e recusa se `public` já tiver tabelas.

```sh
createdb -h <host> -p <port> -U <user> skills_api_restore
DATABASE_URL="postgresql://<user>:<password>@<host>:<port>/skills_api_restore" \
node scripts/restore-selfhosted.ts \
  --from /var/backups/skills-api/<timestamp> \
  --store postgres \
  --assets /var/lib/skills-api/assets
```

Critérios de verificação:

- Saída JSON `{"event":"restore.completed",...}` e exit 0.
- Smoke pós-restore embutido: contagem de versões igual ao manifesto, `version_id` e `content_digest` idênticos, `sha256(definition_json)` conferindo com `content_digest`.
- Restore em destino não-vazio falha com `restore_db_destination_not_empty` ou `restore_assets_destination_not_empty` (exit ≠ 0).
- Manifesto adulterado falha com `manifest_checksum_mismatch`; arquivo adulterado falha com `backup_file_digest_mismatch`; versão divergente falha com `restore_version_mismatch` ou `restore_content_digest_mismatch`.

## 5. Migrations PostgreSQL

```sh
DATABASE_URL="postgresql://<user>:<password>@<host>:<port>/<db>" node scripts/migrate-postgres.ts
```

- Ledger `schema_migrations(name, checksum, applied_at)` com SHA-256 do arquivo SQL.
- Lock consultivo `pg_advisory_lock` durante a aplicação; cada arquivo roda em transação própria.
- Reexecução é idempotente; checksum divergente para arquivo já aplicado aborta com `migration_checksum_mismatch`.
- O entrypoint `apps/selfhosted/main.ts` aplica as migrations automaticamente quando `SKILLS_STORE=postgres`.

## 6. Drill executado (evidência)

Drill automatizado em `tests/pg-store.test.ts` (PostgreSQL real) e `tests/outbox-selfhosted.test.ts` (SQLite real):

1. Popular catálogo (v1/v2, alias, revogação, skill com asset).
2. Executar backup e conferir manifesto.
3. Restaurar em destino vazio e conferir `content_digest`/`version_id` e imutabilidade.
4. Tentar restaurar em destino não-vazio (recusa esperada).
5. Adulterar manifesto e arquivo de dados (recusa esperada).

## 7. Rollback operacional

- Restore sempre em destino novo; troque a variável de ambiente (`SKILLS_DB_PATH`/`DATABASE_URL`) ou o volume apenas após o smoke verde.
- Preserve o backup anterior até a validação do ambiente restaurado.
