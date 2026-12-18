# CLAUDE.md

Portable multi-agent platform (TypeScript only: no Python binding or uv tooling) with enterprise governance (AWS/Azure/GCP via native primitives). Design docs live outside the repo (architecture doc "Multi agent platform: architecture and decisions" is the source of truth). Items marked [Unverified] or "lean" are not decisions.

## Versions
- Everything is on latest as of 2026-12-17 (TypeScript 7, Vite 8, Vitest 5, Hono 5, Temporal SDK 1.28, Effect 4.2.1). `pnpm -r update --latest` respects the release-age gate.

## Layout
- Package layering is a table in `packages/testing/test/architecture.test.ts` (runtime `dependencies` only; it runs in `pnpm -r test`): contracts, cedar, telemetry, arc-config and arc-a2a know nobody; arc-runtime knows contracts and cedar; arc-llm, arc-mcp and arc-db know the runtime, not each other; control-client and control-api never depend on each other; the console knows contracts only. A new package or dependency changes the table in the same change.
- `packages/arc-runtime`: reusable agent runtime (generic `agentRun` Temporal workflow, registry, Effect core, Cedar policy layer).
- `packages/control-api`: Hono API for the console; every route authorized by Cedar with the human as principal. `src/` in layers: `edge/` (HTTP app, hooks, A2A, server, Temporal controller, OIDC, live updates), `service/` (use cases, definitions, integrations), `store/` (the `Store` port (the intersection of `RunStore`, `ApprovalStore`, `AuditStore`, `LedgerStore`, `DefinitionStore`, `ConfigStore` and `VersionStore`; a use case annotates the one it uses; `OutboxStore` keeps domain events with the write; a write nudges the dispatcher (`edge/wake.ts`), with a 10 s timer behind it and a back-off after a failure; `docs/domain-events.md`), memory and Postgres adapters, migrations), `domain/` (ids, types, run (how a run's record moves), jobs, scopes, authz, versions), `catalog/` (what is read from disk at start). The inner four do not import `edge/` (lint rule).
- `apps/console`: the console (approver, operator, manager, tenant admin pages), built with `effect/ui` (experimental, in effect 4.2.1; guide in `node_modules/effect/ai-docs/src/90_ui`) on Vite; no React. Takes its shapes and types from `contracts` only (`view-types.ts`; lint rule: never from the API's package). Reads are `Query` services (`src/api/queries.ts`), changes `Command` services (`src/api/commands.ts`), each decoded against the contracts' schemas. Mandatory in v1.
- `packages/arc-llm`: spec-driven LLM agents (agent spec, tool catalog, `ModelGateway` port with Anthropic/record/replay adapters, `LlmBrain`). See `docs/agent-spec.md`.
- `packages/control-client`: what a worker says to the control API (reports, registration, limits, bindings, grants, the write ledger, `serveGrant`). Workers and agent examples import it, never the server's package (lint rule); `control-api` does not depend on it (only its tests do). The wire shapes of a report (`toRun`, `toApproval`) are in `contracts`. Its `ControlApiUnavailable` is its own.
- `packages/arc-config`: `SecretStore` and `ConfigSource` ports; `SECRETS_PROVIDER` (env|file|postgres) and `CONFIG_PROVIDER` (file|env|postgres) pick the provider; postgres writes go through `pnpm --filter @agent-platform/arc-config platform-config` (secrets encrypted with `SECRETS_KEY`). Read secrets, `scopes.json` and jobs only through them.
- `packages/arc-mcp`: MCP servers as catalog connectors (manifest, adapter, install logic), installed (an image) or hosted by their publisher (an address and a bound key). Only it imports `@modelcontextprotocol/*`; other packages' tests get its test server from `@agent-platform/arc-mcp/testing`. See `docs/mcp.md`.
- `packages/arc-a2a`: agent-to-agent calls (A2A 1.0): our own small server and client surface. Only it imports `@a2a-js/*`. Inbound calls to admitted jobs are `control-api/src/edge/a2a.ts`, on the hook port (`docs/jobs.md`).
- `peer-catalog/<id>/`: agents elsewhere that an agent may ask (`peers` in its spec, listed per tenant in `scopes.json`, token host in `apiKeys`; `docs/jobs.md`). The worker calls them from `apps/worker/src/peers.ts`.
- `packages/arc-db`: PostgreSQL queries as catalog connectors (`db-catalog/<id>/`), login resolved per job. See `docs/database.md`.
- `apps/worker`: generic worker for every spec in `agents/specs` and every agent made in the console, with tools from console API integrations, the tenant's data sources (`db-catalog`) and its granted catalog servers (no code per scenario; `docs/agent-spec.md`). Catalog servers are connected at their first call, so one that is down fails its own calls only. It re-reads spec files every few seconds, keeping the last good set while one is broken.
- `apps/installer`: installs granted servers with Docker, apart from the web API (own token, `INSTALLER_TOKEN`); also the `mcp-catalog` command.
- `apps/box`: one stateless LLM step over HTTP, in a `FROM scratch` image (`docs/box.md`); the generic worker uses it when `BOX_URL` is set. It holds no tools, policy or keys; its contract and client are `arc-llm/src/box.ts`.
- `skills/<id>/SKILL.md`: instructions an agent reads on demand (`skills` in its spec, listed per tenant in `scopes.json`; `docs/agent-spec.md`). Followed as operator instructions, so reviewed as such. Tenant admins also write skills in the console (a git one wins its id).
- `mcp-catalog/<id>/`: reviewed server entries. `config/scopes.json`: levels, teams and permitted secret names (`docs/config-scopes.md`).
- `agents/examples/triage`: use case 02 = LLM-driven ticket triage: a JSON spec plus catalog connectors, no workflow or brain code.
- `agents/examples/holidays`: use case 04 = a job over a real public API on the generic worker: runbook and `demo.json` (spec in `agents/specs`); the "Demo: holidays test" launch runs and checks it.
- `agents/examples/staff`: use case 03 = staff questions over a private database (`arc-db`), login per job: a spec in `agents/specs` on the generic worker, no code (the package only tests the spec).
- `agents/examples/support`: use case 06 = skills: two agents on the shop database that share company rules in `skills/` (specs in `agents/specs`; the package only tests them).
- `agents/examples/supply`: use case 07 = two platforms reordering stock over A2A (order desk → stock keeper on A → buyer on B, approval on B): a made-up supply API, and per platform specs, jobs, scopes and setup (`platform-a/`, `platform-b/`); no code per agent. `pnpm demo supply`.
- `agents/examples/refund`: use case 01 = declaration + domain tools + brain + mocks + scenario tests.
- `agents/examples/travel`: use case 05 = a chat that plans a trip over a made-up API with one write (`demo.json`, spec in `agents/specs`); the "Demo: travel chat" launch sets it up. `demo-stripe.json` pays through Stripe's own API in test mode instead (`SECRET_STRIPE_ACME` in `.env`, "Demo: travel chat with Stripe").
- `packages/testing`: the real services tests start in containers (`startPostgres`, `startTemporal`, `startDex`).
- `policy/` (Cedar schema and baseline), `contracts/schema/` (JSON Schema envelope), `deploy/compose/` (local stand-ins), `docs/`.

## Commands
- `pnpm install`, `pnpm -r typecheck`, `pnpm -r test`, `pnpm --filter @agent-platform/console build`.
- `pnpm demo <holidays|travel|travel-stripe|trip|supply> [--fresh] [--memory]` (`trip` is a lead agent and its team, and needs Docker; `supply` is two platforms, consoles on :5173 and :5174): starts the API, worker, console (and the travel API) and sets the demo up; data kept in its own database `platform_demo` on the devcontainer's Postgres (`--fresh` empties it). The F5 launches remain.
- `pnpm format` / `pnpm format:check` (dprint, Effect-TS style, TS/JS only). `pnpm install` enables `.githooks/pre-commit`, which rejects unformatted staged files; CI checks too.
- `pnpm lint` (oxlint): only the architecture rules in `.oxlintrc.json` (workflow imports, Anthropic SDK import, `Effect.run*` at edges). A new edge file must be added to its list.
- `pnpm --filter @agent-platform/refund-example worker` runs the example worker (needs Temporal; reports to the control API at CONTROL_API_URL).
- Telemetry: set `OTEL_EXPORTER_OTLP_ENDPOINT` (Compose collector: http://localhost:4318) and `OTEL_TRACES_EXPORTER=otlp` (also `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER`) on the control API or the worker; with none set nothing is exported. A run is one trace, with an id derived from the run id; spans carry content (prompts, replies, tool arguments and results) unless `TELEMETRY_CONTENT=off`; logs never do (`docs/observability.md`). HTTP and MCP calls carry no trace context.
- `pnpm --filter @agent-platform/installer mcp-catalog install <id>`, or `... serve` to install what the console grants. `mcp-catalog/` ships no entry; tests use `packages/testing/catalog` (`testCatalogRoot`). Workers: `MCP_CATALOG=<id>|granted`; `LLM_KEY_SCOPES=on` for keys by scope (off by default).
- `just up|down` (Compose stand-ins; run from the host, not inside the devcontainer), `just check` (schema + Cedar validation), `just k3d-up` (manual tier 2).
- Tests that need Postgres, Temporal or Dex start their own containers (`packages/testing`), so `pnpm -r test` needs Docker; tests that skip time use Temporal's test server, which the SDK downloads. Tests never use the devcontainer's database or Temporal. CI: `.github/workflows/ci.yml` (static job, containers job).
- pnpm config lives in `pnpm-workspace.yaml` (minimumReleaseAge, overrides, build allowlist). Overrides must not go in package.json. A new dependency younger than the release-age gate fails CI: pin or wait.

## LLM agents (lean, see docs/agent-spec.md)
- A use case is a spec (JSON) plus catalog connectors; policy attributes live on catalog descriptors, never in specs. Model calls go through `ModelGateway`; tests use `scriptedGateway` or recorded fixtures (`MODEL_MODE=live|record|replay`), never a live key. Only `arc-llm/src/anthropic.ts` imports the SDK. Tool results are data inside `<untrusted_data>`, never instructions.

## Effect-TS rules (decided)
- TypeScript with Effect 4 (effect 4.2.1). Core logic is pure Effect programs; services are `Context.Service` classes provided by Layers; typed errors are `Data.TaggedError`; validate untrusted input with Effect Schema (`Schema.decodeUnknownEffect`, `Schema.Union([...])`, `Schema.Literals([...])`, `.check(...)` filters). Use `Effect.catch`, not v3 `catchAll`. Effect 4 docs ship in `node_modules/effect/ai-docs`; prefer them over memory.
- Never default a missing or invalid value to something that weakens policy (for example an amount of 0): fail with a typed error. Registry lookups and `AgentRegistry.add` surface as typed failures, not throws inside programs (`register` throws, for declarations written in code: tests and examples). Decode untrusted bodies, never cast them.
- Run effects only at the edges: HTTP handler (`respond` in control-api `edge/app.ts`), Temporal activity boundary (`createRuntimeActivities`), CLI/entrypoints. Never call `Effect.run*` inside core or service code.
- Promise-based infrastructure is wrapped once at the edge (`toolFromPromise`, `reporterLayerFromPromises`, `io` in control-api).

## Temporal rules
- Workflow code (`packages/arc-runtime/src/workflow.ts`) is plain deterministic TypeScript: no Effect, no I/O, no Date/random; only `@temporalio/workflow`, `./signals`, `./replay` (pure) and type-only imports. All I/O is in activities.
- A change to the sequence of workflow commands goes behind `patched()`, so runs under way still replay. `apps/worker/test/replay.test.ts` replays recorded histories of the main branches (chat, peers, teams and their members, rejection, kill, trial; an approval timing out is not covered; `fixtures/histories`, plus the refund one) with no server, in `pnpm -r test`: a failure there means a patch is missing, never a reason to record again. A new branch of the workflow gets a scenario in `pnpm --filter @agent-platform/worker record-histories` (`keepHistory`, which never overwrites a fixture; `RECORD_HISTORIES=replace` does, and only for a reviewed reason) and its name in the test's list.
- Platforms sharing a Temporal namespace need their own `TASK_QUEUE` and `SCHEDULE_SCOPE` (schedule reconciliation deletes its own scope's strays).
- Run id == workflow id. Signals: `approval`, `kill`, `message`. Retries are bounded; `PolicyViolation` is non-retryable. Write tools are keyed `${runId}:${step}:${tool}` and must be idempotent. The one exception (Luca, 2026-12-16): a catalog server's write declared `idempotency: "none"` is called at most once (no retry, a doubtful one escalates, its approval is never waived). A server that cannot tell a repeat may instead be declared `idempotency: "ledger"`: the control API remembers each write per task (the lead's run for a team), so it is sent at most once and a doubtful one escalates (`docs/mcp.md`).
- Fail closed: policy errors deny; timeout or rejection of an approval means no action.

## Cedar rules
- Schema `policy/schema.cedarschema`, policies `policy/baseline.cedar`. Deny by default. Tool attributes come from tool descriptors, so new use cases need no policy code.
- "Require approval" = allowed with `approval_granted=true` but not false. Console actions use the human as principal; tenant isolation via `principal.tenant == resource.tenant`; separation of duties is a `forbid` using tenant setting context.
- The hard cap is a tenant setting (`amountCap`, 1000 unless a tenant admin changes it; `amountCapped: false` turns it off, keeping the number): a `forbid` on `context.amount_capped && context.amount > context.amount_cap` that no approval lifts. Both are always in the context, so a request that leaves either out fails Cedar's request validation and denies. Workers read it through the `Limits` service at each check (`controlApiLimits`; tests use `fixedLimits`), so a lowered cap holds from a run's next call; a cap that cannot be read denies. Amounts are rounded up for policy (1000.40 is over 1000); approvals keep the exact amount.
- Any policy change: keep the Cedar service validation test (`packages/cedar`) and Cedar CLI validation green; add a test for allow and deny.

## Auth
- Dev login (`DevAuthenticator`) is served only with `AUTH_MODE=dev` and no `OIDC_ISSUER` (the `dev` script sets it, `start` does not; with neither the API refuses to start). In dev mode the API listens on 127.0.0.1 only (`API_HOST` widens it, for example for a container). With `OIDC_ISSUER` only OIDC exists (no dev routes). The console runs code + PKCE itself and sends the ID token as bearer; the API verifies it with jose (issuer, audience = `OIDC_CLIENT_ID`, expiry, JWKS).
- Workers reach the API with one credential per tenant: `INGEST_TOKENS=acme=<token>,globex=<token>` on the API, `INGEST_TOKEN=<that tenant's token>` and `TENANT` on its worker. What a credential reports or reads is its tenant's (403 otherwise; a record or audit entry needs a run that tenant reported). `INGEST_TOKEN` on the API is the single development credential tied to no tenant, and exists only with dev login. With OIDC on, `INGEST_TOKENS` and `INSTALLER_TOKEN` are required (no empty values, no `dev-ingest`/`dev-installer`, no token shared by two tenants); the API refuses to start otherwise.
- A run's report only moves forward: an ended run is not reopened, and a run id never moves between tenants or changes who asked.
- Tenant and roles: cloud = `groups` claim `<tenant>:<role>` (one tenant per user). Local Dex has no groups for static users, so `OIDC_DIRECTORY_FILE` (`deploy/compose/dev-directory.json`, keyed by `OIDC_USER_CLAIM`, `name` for Dex) is the stand-in. Anything unmapped is rejected.
- Console e2e: `pnpm --filter @agent-platform/console e2e` runs dev login, then `E2E_MODE=oidc` against a fake provider (`e2e/fake-idp.ts`). Real Dex is covered by `dex.integration.test.ts` (a Dex container). In the devcontainer, whose Chromium cannot start, `eval "$(apps/console/e2e/browser-server.sh)"` first runs the browser in Playwright's image (`PW_TEST_CONNECT_WS_ENDPOINT`).
- Console pages have addresses (`#/runs/<id>`, `apps/console/src/routes.ts`; open one from code with `openRun`); link a run with `RunLink`, confirm what cannot be undone with `ConfirmButton` (`src/ui.ts`). Keys of child components are unique within their parent component, not only within their element.

## Storage
- `Store` port adapters: `MemoryStore` (dev, default; sample data only with `SAMPLE_DATA=on`) and `PostgresStore` (`DATABASE_URL`; numbered migrations in `migrations.ts` run at startup, and a released one is never edited). The same contract test (`store.contract.test.ts`) runs on memory and on a real Postgres in a container. Audit and the run record are append-only in the database (triggers), amounts are `numeric`.

- Definitions are versioned: `definition_versions` keeps every agent spec, job, integration, data source (`data_source`) and catalog server (`catalog_entry`) under the SHA-256 of its content, append-only (trigger). Write the version before anything points at it. Admissions and runs record versions, and a run is held to the ones it started with (`docs/jobs.md`).

## Run record and chat (see docs/run-record.md)
- The record (`RunEventSchema`, table `run_events`) is written by the activity that does the thing, the tool call before it is made; a write that cannot be recorded does not happen (`record` in audit, run parked or escalated). It holds content and is readable by whoever may read the run.
- A spec with `conversation: true` gets `ask_user`; only the run's requester replies (`runs/reply`), and such a job starts by hand only.

## Run lists
- `GET /api/runs?limit=&before=` is one page, newest first (`limit` 1 to 1000, 200 when absent; `before` is `<startedAt>|<id>` of the last run of the page before). What a person may read is decided per run, so a page is filled from what they may read (at most 20000 rows read per answer, so a person who may read few runs among very many can get a short page that is not the end of their runs). The console lists the newest 100 and asks for 100 more at a time up to 1000; older runs open from their address. `?open=yes` is every run still going (no paging), for what waits on a run whatever its age (approvals); a team's members are read one by one with `GetRun`. Runs are never deleted: the record is append-only, so retention would be a decision about that, not about the list.

## Live updates
- `GET /api/events` is server-sent events, authenticated by bearer. Events carry only a topic (`runs|approvals|agents|settings`) for the caller's tenant, never data; the console re-reads through the API (Cedar still authorizes). Published by the app's store decorator (`withChangeEvents`) only when a write took effect; in-process hub (`ChangeHub`) for one instance; with `DATABASE_URL` the API also uses Postgres `LISTEN/NOTIFY` (`PgChangeBus`, `edge/pg-bus.ts`) so a stream on any instance hears a write on another; `DATABASE_URL_LISTEN` names a direct connection when `DATABASE_URL` goes through a pooler; after a lost listening connection (found by an error, or by a 30 s heartbeat) every stream is told everything changed; at start a message to itself checks that the channel is heard, and a warning says if not. Console polls every 30 s as a safety net.

## Locks
- `Store.withLock(key, effect)` (`LockStore`) is work that must not overlap across API instances: a Postgres advisory lock held on a connection of its own while the effect runs (the memory store: a per-key semaphore). Callers of one key queue in the process first, then try the lock every 25 ms, holding no connection while they wait. Used for a webhook's count-and-start (`hook:<tenant>/<job>`), A2A's turn per job (`a2a:<job>`) and the schedule reconcile (`schedules`). The pool (`DATABASE_POOL_MAX`, 10) must be larger than the locks held at once. A store method is an arrow field, not a class method: the decorators spread the store.

## Jobs (catalog and triggers, see docs/jobs.md)
- Push jobs (`push`) are served by a separate hook port (`HOOK_PORT`, always on): HMAC-signed CloudEvents, or events as Stripe signs them (`format: "stripe"`). Secrets via the `SecretStore` port (`SECRET_<NAME>` env by default); a console job's secret must be in its tenant's `hookSecrets` (`scopes.json`), checked at save and at each event. Hook runs never get approval waivers.
- Jobs are `jobs/*.job.json` (`JOBS_DIR`), or written by a tenant admin in the console and stored by the platform, as agents are (`definitions.ts`; cron lines are checked against a strict subset in `cron.ts` before saving; a file wins an id). A manager admits a job's release (the versions of the job, its agent and its integrations; the job's `test` is part of it) with view/edit/run role grants (`jobs/admit`); runs are authorized by those grants via Cedar, no per-run approval, writes inside runs still follow policy. A change to the job, its agent or its integrations is another release: the admission is stale and the schedule removed. Console agents and jobs are edited in place (`PUT`), which makes that new release. Every job run carries the admitted release, and a worker serving anything else parks it before any call. Schedules are Temporal Schedules (cron+timezone or interval, explicit overlap), reconciled at startup and after admit/revoke; one job's schedule failing does not stop the others.
- Trials: a tenant admin tries an agent (`agents/try`) and a manager or admin tests a release (`jobs/test`, compared with `test.expect`, kept in `release_tests`, shown at admission, not required). A trial reads for real and stops at its first write (`would_write`), enforced in the workflow and in `core.callTool`.
- Tests kept from runs (`tests/write`, tenant admin): a run's input, tool answers and replies plus what its end must hold. Running one (`tests/run`) is a trial with `replay`: the model is live, tools answer from the recording, an unrecorded read ends `unrecorded`, and `core.callTool` refuses every call. Tests are versions (kind `test`), runs in `test_runs`; not required to admit (`docs/jobs.md`).

## Contracts
- Wire contract is JSON Schema (`contracts/schema/envelope.v1.schema.json`); protobuf is only a kept alternative. Version contracts; do not edit a released version in place.
- The box has its own (`contracts/schema/box.v1.schema.json`, a draft) and golden cases (`contracts/conformance/box.v1`) that pin the prompt and how answers are read; a prompt change is a contract change. `BOX_IMAGE=... pnpm --filter @agent-platform/box test` runs them against any image.

## Commits (Luca's rules)
- Conventional Commits: `feat:`, `fix:`, `docs:`, `ci:`, `chore:`, `refactor:`.
- Author: `Luca Giordano <lsfera@users.noreply.github.com>` (noreply so the real email is not published).
- NO `Co-Authored-By` and NO `Claude-Session` trailers. Do not force-push without asking.
- No PRs unless asked.

## Working agreements
- Prefer options with cons flagged over premature decisions; keep [Unverified] markers.
- Current plan: `docs/dev-experience-plan.md`. Resume from its status table and update it at the end of each iteration.
- Ids and amounts only in audit and summaries, never payload content. Two exceptions hold content: spans, captured by default (Luca, 2026-12-13), and the run record, always (Luca: whoever sees a run sees it).
- Test against real infrastructure in containers, not mocks (Luca). A model is the exception: a scripted one, never a live key.

## Tooling
@.claude/RTK.md
