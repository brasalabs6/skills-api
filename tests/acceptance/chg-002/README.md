# CHG-002 acceptance oracles — `brasalabs6/skills-api`

Executable RED/GREEN oracles for pluggable OIDC identity (CHG-002 / Ramo 9):
`IdentityProvider` port, OIDC/Access/local adapters, `exp` enforcement, JWKS TTL
and per-`kid` rate-limit, bounded clock skew, dev bypass lockdown, single admin
bootstrap, service-token scopes/revocation and cross-workspace isolation.

## Baselines

| Ref | SHA | Meaning |
|---|---|---|
| Base of this Change (`change/skills-api/chg-001`) | `23c05ba1c4b1af98ac59dd8ed1bcbea72f43bbc2` | CHG-001/003/004 integrated; identity still coupled to Access/HS256 stopgap (RED) |
| `main` (original baseline) | `a519ae9cc62fa8e1366ffcf6cc9f1e47b46936e8` | `Merge pull request #1 from brasalabs6/feat/cloudflare-registry-mvp` |

RED evidence was captured against a clean checkout of `23c05ba` in `/tmp`
(`evidence/red-baseline.txt`); GREEN evidence was captured on this worktree
(`evidence/green-candidate.txt`).

## Vectors frozen by the oracles

| Vector | Expected | Oracle |
|---|---|---|
| Token expirado (OIDC e HS256 local) | 401 | `identity_oracle.py` |
| Token assinado por issuer errado | 401 | `identity_oracle.py` |
| Audience errada | 401 | `identity_oracle.py` |
| `kid` desconhecido em rajada (>10) | 401 e fetches de JWKS limitados por minuto | `identity_oracle.py` |
| Skew de 10s dentro da tolerância / 120s acima | 200 / 401 | `identity_oracle.py` |
| Email sem `sub` autenticado | 401 | `identity_oracle.py` |
| `alg:none` / HS256 forjado | 401 | `identity_oracle.py` |
| JWT self-hosted sem `exp` (achado Low R05) | 401 | `identity_oracle.py` |
| Bypass de dev (`x-local-dev-key`) em ambiente implantado | 401 | `identity_oracle.py` |
| Bypass de dev em `APP_ENV=local` + `localhost` + chave correta | 200 | `identity_oracle.py` |
| Bootstrap de segundo admin / email não listado | 403 `identity_not_provisioned` | `bootstrap_oracle.py` |
| Cross-workspace via `x-workspace-id` alheio | 401/404 sem vazamento | `bootstrap_oracle.py` |
| Service token revogado / expirado | 401 | `scope_oracle.py` |
| Escopo ausente (`execution:report` com token `asset:resolve`) | 403 | `scope_oracle.py` |
| Escopo legado (`resolve`/`executions:create`) | 422 | `scope_oracle.py` |

## Oracles

| Oracle | File | Checks |
|---|---|---|
| identity | `oracles/identity_oracle.py` | Porta `IdentityProvider` `(issuer, subject, email, claims)`; OIDC genérico (discovery/`OIDC_JWKS_URL`, TTL default 300s, rate-limit 10/min por issuer, skew default 30s cap 60s, `exp`/`sub`/`email` obrigatórios, `iss`/`aud`, RS256/ES256/PS256); Access (`/cdn-cgi/access/certs`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`); local HS256 com `exp`; bypass de dev fail-closed; ADR-0002 e `tests/identity.test.ts` sem mocks |
| bootstrap | `oracles/bootstrap_oracle.py` | Bootstrap único via `BOOTSTRAP_ADMIN_EMAIL` com zero usuários; segundo bootstrap e email não listado → 403; `x-workspace-id` restrito a memberships próprias; cross-tenant 404 |
| scope | `oracles/scope_oracle.py` | `reg_` com hash SHA-256; escopos exatos `asset:resolve`/`execution:report`; escopo ausente → 403; expirado/revogado → 401; mesmo caminho de auth nos 2 perfis |

Os oráculos combinam verificação estática sobre `BRASA_ORACLE_ROOT` com um probe
comportamental (`helpers/probe.mjs`) que sobe o entrypoint Node real
(`apps/selfhosted/main.ts`), SQLite real e um servidor JWKS local em `127.0.0.1`
com chave RSA sintética — sem Cloudflare e sem mock.

## How to run

```sh
python3 tests/acceptance/CHG-002/run_oracles.py
python3 tests/acceptance/CHG-002/mutants.py
```

`run_oracles.py` executa todos os oráculos de `tests/acceptance/chg-002/oracles/`
e sai 0 somente se todos passarem. `mutants.py` copia o repositório para `/tmp`,
reintroduz um defeito por mutante e exige que o oráculo correspondente falhe;
sai 0 somente se todos os mutantes forem mortos.
