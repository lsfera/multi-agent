# Use case 02: ticket triage driven by a model

An agent reads a support ticket and its customer, and routes it to a queue with a priority, once a person approves. It
is a spec ([`src/triage.spec.json`](src/triage.spec.json)) plus catalog connectors ([`src/catalog.ts`](src/catalog.ts)):
no workflow or decision code. Tickets and customers are in-memory stand-ins. Ticket `T-666` carries a prompt injection,
which must be treated as data.

## Test it

```sh
pnpm --filter @agent-platform/triage-example test     # a scripted model, no key; needs Docker
```

## Run it

It needs a real model: put `ANTHROPIC_API_KEY` in `.env` at the repository root. From the root, in three terminals in
the dev container:

```sh
pnpm --filter @agent-platform/control-api dev
pnpm --filter @agent-platform/console dev
set -a; . ./.env; set +a; pnpm --filter @agent-platform/triage-example worker
```

In the console, as **Mia** (manager), admit a job under **Jobs**, then run it, and approve the routing as **Alice**.

| Job | Starts |
|---|---|
| [`triage-daily`](../../../tenants/acme/jobs/triage-daily.job.json) | by hand, or weekdays at 09:00 Europe/Rome, for ticket `T-100` |
| [`triage-on-ticket`](../../../tenants/acme/jobs/triage-on-ticket.job.json) | by a signed `com.acme.ticket.created` event carrying `ticketId` |

For the webhook, set `SECRET_TRIAGE_HOOK` for the control API and post the event to
`localhost:8788/hooks/triage-on-ticket`, signed as [docs/jobs.md](../../../docs/jobs.md) describes.

[Unverified] These steps were written from the code and configuration and not run for this page.
