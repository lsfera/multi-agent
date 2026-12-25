# Use case 03: questions over a private database, with a login per job

A staff member asks about a customer, and an agent answers from the shop database. It only reads. The agent is a spec
([`staff-assistant`](../../../tenants/acme/agents/staff-assistant.spec.json)) over the four queries of the `shop` data source, served by
the generic worker; this folder only tests that spec.

Which database login a run uses depends on its job:

| Job | Login | May read |
|---|---|---|
| [`staff-customer-check`](../../../tenants/acme/jobs/staff-customer-check.job.json) | the tenant's shared one | customers, orders, tickets |
| [`staff-refund-review`](../../../tenants/acme/jobs/staff-refund-review.job.json) | one bound to this job | also refunds |

## Test it

```sh
pnpm --filter @agent-platform/staff-example test
```

## Run it

Seed the invented shop data and follow **The staff agent** in [docs/database.md](../../../docs/database.md#the-staff-agent).
It needs `ANTHROPIC_API_KEY` in `.env`.

Rows a tool returns are kept in the run record, which approvers, operators and administrators of the tenant can read,
whatever login the job used.
