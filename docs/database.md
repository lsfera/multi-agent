# Databases as tools (DRAFT)

Items marked [Unverified] are not confirmed.

`packages/arc-db` turns the reviewed queries of a data source into catalog tools. It opens the connection itself, so each
job can log in as itself or share a login. It is apart from the MCP catalog (`docs/mcp.md`).

The generic worker (`apps/worker`) serves every data source its tenant has, so an agent that names a query needs no
code: a spec file among the tenant's (`tenants/<tenant>/agents`), or an agent made in the console, where the queries are offered as tools of the
"database" they come from.

```
db-catalog/<id>/source.json (reviewed in git)      which queries exist, and their policy attributes
config/scopes.json        (reviewed in git)        which tenant has the source, which secret names it may bind
console Keys                                       which name applies: tenant, team or job
worker's SecretStore                               the connection string behind the name
database roles             (the database admin)    what each login may read
```

## Which login a run uses

The slot is `db.<source>.url`. The most specific binding wins (job, then team, then tenant), with the rules of
`docs/config-scopes.md`. There is no organization level, so tenants never share a login by default.

- A job file with `"ownDatabaseLogin": true` accepts only a binding on that job. Without one, its queries fail.
- A job the control API does not know gets no login.
- A run started without a job uses the tenant's login.
- Changing a job's login makes its admission stale until a manager admits it again.

Any manager of the tenant may bind any of the tenant's permitted names to a job. The list in `scopes.json` is the
control on who can use a powerful login.

## What limits a query

- The database role. Grant `SELECT` on views made for agents, not on tables.
- Only the SQL in `source.json` runs; arguments are passed apart from it.
- A read-only transaction, and a 3 second limit enforced by the database.
- At most 50 rows (the answer says `truncated`) and 32 KB, declared columns only.
- Verified TLS: the connection string needs `sslmode=verify-full`. `DB_ALLOW_PLAINTEXT=on` turns that off for a local
  stand-in [Unverified: no run against a TLS server yet].

## Versions

A data source is a version of its own (kind `data_source`, the hash of its `source.json` as read): a job's release holds
the version of every source its agent reads, so a change to the queries makes admissions stale until a manager admits
again (`docs/jobs.md`). The control API and the worker each read `db-catalog/` (`DB_CATALOG_DIR`); a worker whose copy
of a source differs from the control API's does not serve it, and says so in its log.

Rows go to the model provider and, by default, into traces (`TELEMETRY_CONTENT=off` stops the latter). The name of the
login used is on the tool span and in the log, not in the audit trail; admissions record which name a job had.

## Try it with the invented shop data

```sh
# inside the dev container
docker exec -i -e SHOP_STAFF_PASSWORD=dev-shop-staff -e SHOP_BILLING_PASSWORD=dev-shop-billing \
  agent-platform-postgres-1 psql -q -U platform -f - postgres < db-catalog/shop/seed.sql
export SECRET_DB_ACME_STAFF=postgres://shop_staff:dev-shop-staff@postgres:5432/shop
export SECRET_DB_ACME_BILLING=postgres://shop_billing:dev-shop-billing@postgres:5432/shop
pnpm --filter @agent-platform/arc-db test
```

`shop_staff` reads customers, orders and tickets; `shop_billing` also reads refunds.

## The staff agent

`tenants/acme/agents/staff-assistant.spec.json` lists the four shop queries; the generic worker serves it. There is no code for
it: `agents/examples/staff` only tests the spec against the shipped source.

1. Seed the database (above) and put `ANTHROPIC_API_KEY` in `.env`.
2. Start **Stand-ins: API + Console + generic worker (shop database)** in VS Code.
3. In **Keys**, as Carol (tenant admin), bind `db.shop.url` at tenant level to `db-acme-staff`. As Mia (manager), bind it
   on the job `staff-refund-review` to `db-acme-billing`.
4. In **Jobs**, as Mia, admit the two staff jobs, then run them.
5. For your own questions, as Carol in **Agents**, make an agent with the shop queries and try it, or make a job for it.

## Gaps

- **The run record holds the rows a tool returned** ([run-record.md](run-record.md)), and approvers, operators and
  administrators of the tenant can read it in the console, whatever login the job used and whoever holds its grants.
- The generic worker takes its model key from the environment only (no `LLM_KEY_SCOPES`).
- No browsing or free-form SQL.
- The console cannot try a query by hand.
- Data sources are listed per tenant in `scopes.json`; an unknown id there is not reported.
- A connection per call, no pool.
