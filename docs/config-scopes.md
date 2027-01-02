# Keys by scope (DRAFT)

A **slot** (`llm.anthropic.apiKey`, `mcp.<server>.password`) is bound to a secret **name** at a level. Values stay in
the secret store (below).

| Level | Set by | Where |
| --- | --- | --- |
| organization | the platform owner | `scopes.json` (by default `config/scopes.json` in git) |
| tenant | tenant admin | console **Keys**, or the catalog's Connect step |
| team (a named group of jobs: `team` in the job file) | manager | console **Keys** |
| job | manager | console **Keys** |

- The most specific binding wins, unless a wider one does not allow override.
- `levels` in `scopes.json` says which levels a customer uses.
- A tenant may bind only the names listed for it there.
- Server passwords bind at organization or tenant level only.
- Database logins (`db.<source>.url`) bind at tenant, team or job level, never organization (`docs/database.md`).
- Nothing bound means the step fails. A binding whose name is no longer permitted fails too; it does not fall back.
- A job admission records which keys applied: model keys, database logins and the key of each hosted catalog server
  its agent reads. Changing them makes it stale until a manager admits the job again.

## API integration keys, and tokens of remote agents

A secret used as the subscription key of an API integration, or as the token of an agent elsewhere (a peer, of git or
added in the console), is listed apart, with the hosts it may be sent to:

```json
"tenants": { "acme": { "apiKeys": { "api-acme-parcels": ["api.parcels.example"] } } }
```

An integration's address, and that of a remote agent's card, is typed into the console, so this list in git is what stops
a secret being sent elsewhere. A host is its name only: a secret permitted for it may be sent to any port of it, over https, or
over http too when the host is in the worker's `REST_INTERNAL_HOSTS`.
These names are separate from `secrets`: keep database logins and model keys out of this list.

The secrets a webhook made in the console may check events with are listed too, as `hookSecrets`:

```json
"tenants": { "acme": { "hookSecrets": ["hook-acme-stripe"] } }
```

A console job's webhook can name only one of these; the list is checked again at each event, so removing a name stops
the hooks that use it. Jobs in git name their secret in the job file and are reviewed there.

How many of a tenant's runs may be at work at once is here too, as `concurrentRuns`. It is the operator's to set, as
it protects the other tenants; without it there is no limit. The runs over it wait their turn
([jobs.md](jobs.md#how-many-runs-at-once)):

```json
"tenants": { "acme": { "concurrentRuns": 20 } }
```

A chat channel of the tenant can be told when an approval waits, as `approvalsChannel`: the name of the secret that is
the channel's address ([hosts.md](hosts.md#telling-a-channel-that-an-approval-waits)). A secret, as whoever has the address
can write there, and the operator's to set, as it says where the platform sends something:

```json
"tenants": { "acme": { "approvalsChannel": "acme-approvals" } }
```

Which worker machines do a tenant's work is said by its `pool`, a name that the machines have too
([hosts.md](hosts.md#pools-of-worker-machines)). A tenant without one is in the pool `shared`:

```json
"tenants": { "northwind": { "pool": "northwind" } }
```

One name is the platform's own and is refused in all of these lists: `temporal`, the credential the control API and the
workers reach Temporal with ([jobs.md](jobs.md)). So are the other ways to write it (`Temporal`, `temporal.next`), which
read the same value.

## Providers

Where secrets and configuration documents are kept is a deployment choice. Both ports are in `packages/arc-config`; a
process picks its provider by name, and an unknown name stops it at startup.

**Secrets** (`SECRETS_PROVIDER`): a name gives the current values, newest first. A store that cannot answer is an error,
never "not configured".

| Provider | A secret `tickets-hook` is |
| --- | --- |
| `env` (default) | `SECRET_TICKETS_HOOK`, and `SECRET_TICKETS_HOOK_NEXT` while rotating |
| `file` (needs `SECRETS_DIR`) | the files `tickets-hook` and `tickets-hook.next` in that directory |
| `postgres` (needs `SECRETS_KEY`) | rows of `platform_secrets`, encrypted |

A mounted directory is also how Kubernetes and the Secrets Store CSI driver deliver secrets, including from cloud secret
managers [Unverified: not tried]. In the `env` form `a-b` and `a.b` are the same variable.

**Configuration documents** (`CONFIG_PROVIDER`): `scopes.json` and each tenant's jobs, read by the control API at startup, and
the agents, read by each worker: `agents/<id>.spec.json` for all tenants, `tenants/<tenant>/agents/<id>.spec.json` for one.
Skills are always files.

| Provider | Documents are |
| --- | --- |
| `file` (default) | the file at `SCOPES_FILE` (default `config/scopes.json`) and those in `TENANTS_DIR` (default `tenants`), `AGENTS_DIR` and `JOBS_DIR` |
| `env` (needs `PLATFORM_CONFIG`) | one JSON object, `{ "scopes.json": {...}, "tenants/acme/jobs/x.job.json": {...} }` |
| `postgres` | rows of `platform_config` |

Whoever can write the configuration provider sets the organization's keys, the names each tenant may use and the jobs:
protect it like the repository. A new provider (for example a cloud service) is one entry in `secretProviders` or
`configProviders`.

## PostgreSQL

The database is `SECRETS_DATABASE_URL` or `CONFIG_DATABASE_URL`, else `DATABASE_URL`. `SECRETS_PROVIDER` and
`CONFIG_PROVIDER` are chosen separately, and setting `DATABASE_URL` alone changes neither.

```sh
export SECRETS_KEY=...   # once: openssl rand -base64 32. Keep it outside the database.
alias pc='pnpm --silent --filter @agent-platform/arc-config platform-config'
pc init
printf %s "$VALUE" | pc secret set llm-acme         # values come from stdin only
pc config put scopes.json config/scopes.json
pc config put tenants/acme/jobs/triage-daily.job.json tenants/acme/jobs/triage-daily.job.json
pc secret list; pc config list                       # names, when and by which database user
```

- Values are encrypted before they leave the process (AES-256-GCM, bound to the secret's name), so the database and its
  backups hold ciphertext. A wrong key or an altered row is an error.
- **A process that can read one secret here can read all of them.** Workers of tenants that must not see each other's keys
  each need a database of their own (`SECRETS_DATABASE_URL`), or the `file` provider. The credential for Temporal has one
  name for every process, so on a shared database it cannot differ ([temporal-access.md](temporal-access.md)).
- Every process that reads secrets needs the database and `SECRETS_KEY`. Give it a role that can only read: create the
  role in PostgreSQL, then `pc grant-reader <role>`. The command itself needs a role that can write.
- Rotating a secret: `set --next` with the new value, then `set` it, then `rm --next`. Secrets are read on each use.
- Configuration is read when the control API starts: restart it after `config put`.
- `config put` replaces one document; a job removed from git stays until `config rm`.

### Changing `SECRETS_KEY`

1. Restart every reader with the new key in `SECRETS_KEY` and the old one in `SECRETS_KEY_PREVIOUS`.
2. Run `pc rekey` with the same two variables. It can be repeated, and fails on a value neither key opens.
3. Restart the readers without `SECRETS_KEY_PREVIOUS`.

Until step 1 is complete, a reader still on the old key alone cannot read a value written with the new one.

## Model keys

A worker uses scoped keys when `LLM_KEY_SCOPES=on`. **The default is off**, which keeps the one key from the
environment. With it on, the organization default is the secret `llm-default` (`SECRET_LLM_DEFAULT`), and the worker asks
the control API which name applies to the run's tenant and job. The key is passed to the model adapter apart from the
request, so it is not in recordings, Temporal history or logs.

## Gaps

- PostgreSQL: no history of earlier values or documents.
- No team membership for users: any manager of the tenant may set any team's binding.
- No providers that call a cloud secret manager or configuration service.
- The MCP catalog, Cedar policies and agent specs are not read through the configuration provider.
- Deployment tokens (`INGEST_TOKEN`, `INSTALLER_TOKENS`), the database URL and provider keys used without
  `LLM_KEY_SCOPES` are still read from the environment directly.
- [Unverified] against a live model key.
