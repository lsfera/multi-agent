# agent-platform

A portable multi-agent platform in TypeScript, with enterprise governance. An agent is a JSON spec plus reviewed
connectors. It runs as a durable Temporal workflow, every tool call is checked by a Cedar policy, a write waits for a
person, and each run keeps a record of what was asked, called and answered. A lead agent can hand tasks to a team.

The design documents live outside this repository. Items marked [Unverified] in `docs/` are not confirmed.

## Start here

Open the repository in the dev container, which provides PostgreSQL and Temporal, then:

```sh
pnpm install
pnpm demo holidays    # or travel, travel-stripe, trip, supply
```

`pnpm demo` starts the control API, the worker and the console (<http://localhost:5173>, with demo accounts), then sets
the demo up. The demos use [Ollama](https://ollama.com) on your machine: `ollama pull qwen3.8:27b-mlx`. `--fresh` empties
the demo's database first, `--memory` keeps nothing.
`travel-stripe` also needs a Stripe test key in `.env` ([travel guide](agents/examples/travel/README.md#pay-in-stripes-test-mode)).

## Use cases

| # | What it shows | Agents and jobs | Guide |
|---|---|---|---|
| 01 | A refund that waits for approval, with fault scenarios | `refund-agent`, no job | [refund](agents/examples/refund/README.md) |
| 02 | Ticket triage driven by a model: by hand, on a schedule or by webhook | `ticket-triage`: `triage-daily`, `triage-on-ticket` | [triage](agents/examples/triage/README.md) |
| 03 | Questions over a private database, with a login per job | `staff-assistant`: `staff-customer-check`, `staff-refund-review` | [staff](agents/examples/staff/README.md) |
| 04 | A job over a real public API | `holidays-assistant`: `holidays-italy` | [holidays](agents/examples/holidays/README.md) |
| 05 | A chat that plans a trip and makes an invoice, or takes a Stripe payment | `travel-assistant`: `travel-chat`; `travel-stripe`: `travel-stripe-chat`; `travel-paid`: `travel-paid` | [travel](agents/examples/travel/README.md) |
| 05 | A lead agent and its team arranging two people's trip (needs Docker) | `trip-desk` with `scout`, `fares`, `billing`: `trip-chat` | [travel, the team](agents/examples/travel/README.md#a-team-two-travellers-one-lead) |
| 07 | Two platforms reorder stock: agents ask each other over A2A, and the purchase order is approved where it is made | A: `order-desk`, `stock-keeper`; B: `buyer` | [supply](agents/examples/supply/README.md) |

Their agents, jobs and skills belong to the made-up tenant `acme`, in [`tenants/acme`](tenants/README.md).

## Layout

| Path | What is there |
|---|---|
| `packages/arc-runtime` | the agent run as a Temporal workflow, and the Cedar policy layer |
| `packages/arc-llm` | agents from specs: prompt, tools, model gateways |
| `packages/arc-mcp`, `packages/arc-db` | MCP servers and database queries as tools |
| `packages/arc-config` | where secrets and configuration are read from |
| `packages/control-api`, `packages/control-client`, `apps/console` | the API, what workers say to it, and the web console |
| `apps/worker`, `apps/installer`, `apps/box` | the generic worker, the MCP installer, one isolated LLM step |
| `apps/author` | the author's kit: starts, checks and zips an agent pack, by hand or through an AI assistant |
| `apps/temporal-access` | keys, namespaces and credentials for a Temporal server that checks its callers |
| `policy`, `contracts`, `deploy` | Cedar schema and policies, wire contracts and author formats, local stand-ins |

## Checks

```sh
pnpm -r typecheck
pnpm -r test          # needs Docker: tests start their own PostgreSQL, Temporal and Dex
pnpm lint
pnpm format:check
pnpm --filter @agent-platform/console build
```

## Documents

- **Using the console**: [user manual](docs/user-guide.md), for approvers, operators, managers and tenant administrators;
  the console links to it as a website with a search (`apps/manual`)
- Agents and jobs: [agent spec](docs/agent-spec.md), [jobs](docs/jobs.md), [run record and chat](docs/run-record.md)
- Writing agents: [with an AI assistant](docs/write-agents-with-ai.md), [agent packs](packs/README.md), [their formats, a beta](docs/author-formats.md), [a tool of your own](docs/write-tools.md)
- Tools: [MCP servers](docs/mcp.md), [databases](docs/database.md)
- Operations: [keys by scope](docs/config-scopes.md), [traces and logs](docs/observability.md),
  [debugging](docs/debugging.md), [the box](docs/box.md), [access to Temporal](docs/temporal-access.md),
  [running on one machine or several, and moving a tenant](docs/hosts.md)
- Plans: [current](docs/dev-experience-plan.md), [orchestration](docs/orchestration-plan.md),
  [job input modes](docs/job-input-modes.md), [web search](docs/web-search-plan.md),
  [tools in any language](docs/mcp-tools-plan.md), [scaling out](docs/scaling-plan.md), [deployment](docs/deployment-plan.md),
  [WhatsApp](docs/whatsapp-channel-plan.md), [use case 01](docs/use-case-01.md)
