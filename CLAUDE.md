# CLAUDE.md

Portable multi-agent platform with enterprise governance (AWS/Azure/GCP via native primitives). Design docs live outside the repo (architecture doc "Multi agent platform: architecture and decisions" is the source of truth). Items marked [Unverified] or "lean" are not decisions.

## Layout
- `packages/arc-runtime`: reusable agent runtime (generic `agentRun` Temporal workflow, registry, Effect core, Cedar policy layer).
- `packages/control-api`: Hono API for the console; every route authorized by Cedar with the human as principal.
- `apps/console`: React/Vite console (approver, operator, tenant admin views). Mandatory in v1.
- `agents/examples/refund`: use case 01 = declaration + domain tools + brain + mocks + scenario tests.
- `policy/` (Cedar schema and baseline), `contracts/schema/` (JSON Schema envelope), `deploy/compose/` (local stand-ins), `docs/`.

## Commands
- `pnpm install`, `pnpm -r typecheck`, `pnpm -r test`, `pnpm --filter @agent-platform/console build`.
- `just up|down` (Compose stand-ins; run from the host, not inside the devcontainer), `just check` (schema + Cedar validation), `just k3d-up` (manual tier 2).
- Temporal-dependent tests (refund scenarios and console scenarios) need Temporal on :7233 and normally run only in CI (`.github/workflows/ci.yml`: static job, containers job). Without Docker, rely on typecheck plus Temporal-free tests.
- pnpm config lives in `pnpm-workspace.yaml` (minimumReleaseAge, overrides, build allowlist). Overrides must not go in package.json. A new dependency younger than the release-age gate fails CI: pin or wait.

## Effect-TS rules (decided)
- TypeScript with Effect, effect 3.22.6 (Effect 4 migration is open). Core logic is pure Effect programs; services are `Context.Tag`s provided by Layers; typed errors are `Data.TaggedError`; validate untrusted input with Effect Schema.
- Run effects only at the edges: HTTP handler (`respond` in control-api `app.ts`), Temporal activity boundary (`createRuntimeActivities`), CLI/entrypoints. Never call `Effect.run*` inside core or service code.
- Promise-based infrastructure is wrapped once at the edge (`toolFromPromise`, `reporterLayerFromPromises`, `io` in control-api).

## Temporal rules
- Workflow code (`packages/arc-runtime/src/workflow.ts`) is plain deterministic TypeScript: no Effect, no I/O, no Date/random; only `@temporalio/workflow` and type-only imports. All I/O is in activities.
- Run id == workflow id. Signals: `approval`, `kill`. Retries are bounded; `PolicyViolation` is non-retryable. Write tools must be idempotent, keyed `${runId}:${step}:${tool}`.
- Fail closed: policy errors deny; timeout or rejection of an approval means no action.

## Cedar rules
- Schema `policy/schema.cedarschema`, policies `policy/baseline.cedar`. Deny by default. Tool attributes come from tool descriptors, so new use cases need no policy code.
- "Require approval" = allowed with `approval_granted=true` but not false. Console actions use the human as principal; tenant isolation via `principal.tenant == resource.tenant`; separation of duties is a `forbid` using tenant setting context.
- Any policy change: keep `validatePolicies` test and Cedar CLI validation green; add a test for allow and deny.

## Contracts
- Wire contract is JSON Schema (`contracts/schema/envelope.v1.schema.json`); protobuf is only a kept alternative. Version contracts; do not edit a released version in place.

## Commits (Luca's rules)
- Conventional Commits: `feat:`, `fix:`, `docs:`, `ci:`, `chore:`, `refactor:`.
- Author: `Luca Giordano <lsfera@users.noreply.github.com>` (noreply so the real email is not published).
- NO `Co-Authored-By` and NO `Claude-Session` trailers. Do not force-push without asking.
- No PRs unless asked.

## Working agreements
- Prefer options with cons flagged over premature decisions; keep [Unverified] markers.
- Ids and amounts only in audit and summaries, never payload content.
