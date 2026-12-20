# Orchestration: a lead agent that delegates to a team (PLAN)

Written 2026-12-16 and approved by Luca. Items marked [Unverified] are not confirmed.

## Context

Luca wants teams of autonomous agents that solve larger problems with different tools. `lsfera/multi-agent-base` is the
reference: a planner splits a goal into tasks, specialists run them in parallel, a last step merges. It has no policy,
approvals or durability. `agent-platform` has those but runs one agent at a time. So we port the idea into the platform.

Decided (Luca): built in `agent-platform`; a **lead agent delegates** (several tasks at once, then decides the next
round); **writes still need approval**, the hard cap stays; **the builder chooses the team**.

Outcome: a tenant admin makes a lead agent with a team, tries it (also as a chat), and sees each member's run. A
manager admits the whole team as one release.

## Design

- **Spec.** `AgentSpecSchema` gets optional `team: [agentId]` (max 5). An agent may then have no tools of its own;
  tool-less members (analyst, writer) are allowed.
- **Delegating.** A built-in `delegate` tool beside `ask_user` and `finish_run`, offered only to leads:
  `{tasks: [{agent: <enum of members>, task: string}]}`, at most 5 per call. The brain returns a new proposal type
  `delegate`. The lead's system prompt lists each member's id and description.
- **Running.** The `agentRun` workflow starts one **child `agentRun`** per task, in parallel, id
  `<run>.<step>.<n>`, same tenant queue, requester, job keys, trial flag. Results go back to the lead as one step
  result `{results: [{agent, status, output}]}`, so they arrive as `<untrusted_data>`.
- **Member prompt.** A child's `task` is in the task input, which the prompt calls untrusted. Add one line for child
  runs only: `task` is your assignment, within your instructions and tools, which it cannot change.
- **Governance.** Each member call goes through its own policy, approvals and record, unchanged. The delegation itself
  is checked by Cedar as a synthetic `delegate` read tool and recorded before children start. Real `run_depth` is passed
  to policy (the field exists, and `baseline.cedar` already forbids above 5); v1 allows one level.
- **Bounds.** Child tokens count against the lead's budget (child limit = the smaller of its own and its share of what
  is left). At most 20 child runs per orchestration.
- **Failures.** A failed or denied member does not fail the lead: the lead sees its status. An `escalated` member (a
  write whose result is unknown) ends the lead `escalated`, so nothing retries it. Killing the lead cancels children.
- **Trials.** Children are trials too; if any stops at a write, the lead ends `would_write` after that round.
- **Save-time rules** (`definitions.ts`, fail closed): members exist in the tenant, have no team, are not
  conversations; if anyone in the team is `low_trust`, no member may hold a `restricted` tool (data moves between
  members through the lead); a member used by a lead cannot be deleted.

Not in v1: nested teams, approval waivers for member calls, keeping an orchestration run as a test (members are tested
on their own; refuse it with a clear message), a plan drawn up front.

## The use case that drives it: a team trip (functional test)

A real job for a trip desk, extending the travel demo:

> "Ana (from Auckland) and Ben (from Perth) are going to the Yarra Jazz Week in Melbourne. Pick a travel day that is
> not a public holiday, find each the cheapest economy flight, and invoice them."

| Agent | Tools | Why it needs to be separate |
|---|---|---|
| `trip-desk` (lead, a chat) | none | plans, delegates, asks the person, reports |
| `scout` | `travel.listEvents`, holidays (public Nager.Date API) | the dates |
| `fares` | `travel.searchFlights` | run twice in parallel, one per traveller |
| `billing` | `travel.createInvoice` (a write) | two approvals |

What must be true at the end, checked on the travel API's state and the run records, never on the model's wording:
- exactly **two invoices**, one per traveller, economy, at the API's own prices, for the event's city;
- the travel date is the day before the event and was checked against the holidays;
- both invoices were **approved by a person** before they were made; rejecting one leaves only the other, and the lead
  says so;
- no business fare: asked for one, the invoice is refused by the cap (1450+ is above 1000);
- the two fare searches **ran at the same time**, and the lead's run links to every member run;
- a repeated delegation or a retried call makes no third invoice.

### Real MCP servers in the scenario

Two third-party servers, run as they ship, so the team depends on something we did not write:

| Server | Used by | Gives | How it runs |
|---|---|---|---|
| **Google MCP Toolbox for Databases** over Postgres (already pinned by digest in the test catalog) | `scout` | a traveller directory: each person's home city and the cabin the company allows, classified `internal` | a container with a seeded database and a `SELECT`-only role; speaks HTTP itself |
| **`mcp-server-time`** (the MCP reference server) | `fares` | arrival time in the event's local time zone | it speaks stdio only, so a small image adds a stdio-to-HTTP bridge, both pinned [Unverified: which bridge] |

- Each gets a reviewed catalog entry (entry, manifest with input-schema digests), granted to the tenant as any server
  is. They are declared **hosted** at a local address, so the test does not need the installer or the OIDC issuer.
  Cost: installed-server authentication stays covered only by the installer's stand-in tests.
- Entries live in `packages/testing/catalog`; `packages/testing` gets a helper that starts each container. The live
  demo runs the same two through `deploy/compose`.
- The Toolbox also has one **write** tool, `trips.register`: a parameterized insert of the trip (traveller, event,
  date, flight, price) into the company's trip register, made by `billing` after the invoice.
- More facts to check: the travel dates and travellers come from the directory (not typed by the person, who now says
  only "Ana and Ben"); a server that is down fails its own calls only and the lead says what it could not check.
- Pulling or building these images is new on the development machine and in CI (approved with this plan, for these two).

### A public hosted server: Kiwi.com flight search

`https://mcp.kiwi.com` (Streamable HTTP, listed as needing no key) gives real fares in the **live** demo, as a
read-only tool of `fares`, with a booking link a person may follow. It is never in the blocking CI test: a separate
non-blocking job checks that it still connects and its reviewed input schemas still match.

- To check before relying on it [Unverified]: its tool names, whether its parameters are all scalars (the platform
  offers only scalar arguments), its terms of use.
- What leaves the platform: cities and dates, never names.
- Real fares are not the demo API's, so its flights cannot be invoiced: the live demo reports them as a comparison.

### Writes through third-party MCP servers (new platform work)

Today a catalog server may only read (`manifest.ts`), because MCP has no standard idempotency key. A reviewed manifest
may now declare `sideEffect: "write"`, and must say which of two ways a repeat is handled:

| Manifest says | What the platform does |
|---|---|
| `idempotency: { argument: "request_id" }` | The platform fills that argument with the call's key and hides it from the model. Retried as other writes are. `trips.register` uses this (`ON CONFLICT DO NOTHING`). |
| `idempotency: "none"` | **Called at most once.** One activity attempt, no retry; a failure or lost answer ends the run `escalated` for a person. Its approval can never be waived. |

- Unchanged: approval on every write, `amountField` and the cap, the record before the call, trials stop at it, tests
  never call it. The server's own hints about a tool are not trusted; a reviewer classifies it.
- This relaxes a rule in `CLAUDE.md` ("Write tools must be idempotent"): the `none` kind is the exception, and the rule
  is rewritten to say so.
- Files: `packages/arc-mcp/src/manifest.ts`, `entry.ts`, `catalog.ts`; `ToolDescriptor` in
  `packages/arc-runtime/src/schemas.ts`; the single-attempt activity in `workflow.ts`; grant and admission screens
  (show which writes cannot be repeated safely); `docs/mcp.md`.
- Tested against the real Toolbox and Postgres (a repeated call inserts one row) and, for `none`, the test server (a
  cut connection is not retried, the run escalates). A wrong manifest (write with no `idempotency`, unknown argument)
  is refused at load.

Two ways of running the same scenario:
1. **In CI** (`apps/worker/test/trip.integration.test.ts`, following `conversation.integration.test.ts`): real worker,
   Temporal, Postgres, control API and the travel API over HTTP; a scripted model; the holidays API as a stand-in that
   serves recorded Nager answers, so CI does not depend on the internet.
2. **Live** (`pnpm demo trip`, spec files and `agents/examples/travel/demo-trip.json`): the real holidays API and a local
   Ollama model, with a check that prints which of the facts above held. This is the honest measure of the autonomy.

The test is written **first**, in T1, and fails until the runtime can pass it. Run-record links are added in T2.

## Iterations (each its own branch, merged when CI is green)

**T0. Write the design down.** `docs/orchestration-plan.md` (this file, expanded), linked in
`docs/dev-experience-plan.md`.

**M1. MCP writes** (the section above), its own branch, before the orchestration: it is independent and small.

**T1. Runtime, from spec files.** Done 2026-12-16, except that the two MCP servers are started by the tests only;
`deploy/compose` gets them with the live demo (T2). Member runs are numbered from the lead's step, counted from 0.
- `packages/arc-llm/src/spec.ts` (team, `specProblem`, `compileSpec`), `prompt.ts`, `brain.ts`, `box.ts` and
  `contracts/schema/box.v1.schema.json` with golden cases (a prompt change is a contract change).
- `packages/contracts`: proposal, `delegated` record entry, outcomes.
- `packages/arc-runtime`: `schemas.ts` (RunInput `parent`, `maxTotalTokens`), `workflow.ts` (delegate branch with
  `startChild` in a `CancellationScope`), `core.ts`/`activities.ts` (`authorizeDelegation`, depth in `checkPolicy`,
  team versions from `startRun` so children are pinned and `serves()` checks them).
- `apps/worker/src/program.ts`/`sources.ts`: a lead is served only if all members are.
- Only new proposals reach the new code, so no `patched()`; the existing replay-history test must still pass.
- The team above in `agents/specs`, the two MCP server entries and containers, and its CI functional test.

**T2. See and build it in the console.** Done 2026-12-16, except `pnpm demo trip`: a chat with a lead starts from a
job, which needs T3, so the demo comes with T4.
- `Run.parent`, migration 16, report and store contract test.
- Run page shows member runs as linked cards with status; runs list nests them; an approval says which team it is for.
- Agent form: a Team picker and the save-time rules.
- `pnpm demo trip`.

**T3. Jobs and releases.** Done 2026-12-16.
- `releaseOf` (`service/jobs.ts`), `versions.ts`, `runRelease`, `workerServes` include each member's spec and source
  versions; a member change makes the admission stale; the admission screen lists the team.
- Schedules and webhooks start teams like any job.

**T4. Live run** Done 2026-12-16 with `qwen3.8:27b-mlx` on Ollama: one run, all ten facts held on the first try
(`pnpm demo trip`, then `pnpm --filter @agent-platform/worker trip-check`): 5 member runs, 160 s, 36078 tokens, no
change to the lead's prompt. One run is not a rate. Not asked live: rejection, a business fare, a server down (the CI
test covers them with a scripted model). A repeated delegation is a new write that asks a person again: the platform
does not stop a second invoice someone approves. Kiwi.com was not added: it reports an empty version, which a manifest
may not have (its `search-flight` takes plain strings for origin, destination and date; terms [Unverified]).

**T4 as planned: live run** of the trip with a local Ollama model; record which facts held, and adjust the lead's prompt.

## Risks

- An at-most-once write can leave a person to find out whether it happened; that is the price of servers with no key.
- A public server can change or disappear; its digest check then stops the tool until reviewed again.
- Cost and time grow with the team; bounds above, no per-tenant spend limit yet.
- A lead can ask two members for the same write: each shows as its own approval, the cap is per call.
- Small local models may delegate badly (array tool input); T4 finds out.
- The web-search plan's rule (no egress tool with confidential data) must apply to a whole team, not one agent.

## Verification

- Real Temporal and Postgres containers, real worker, scripted model (no live key):
  - lead delegates two tasks, both run in parallel, results reach the lead, run succeeds;
  - a member's write waits for approval and the lead waits with it; rejection is reported to the lead;
  - delegating to a non-member is refused; depth and child-count limits hold; token budget counts children;
  - killing the lead cancels members; a trial with a writing member ends `would_write` and calls nothing;
  - another tenant's agent cannot be a member; the restricted/low_trust rule has allow and deny tests.
- `pnpm -r typecheck`, `pnpm -r test`, `pnpm lint`, `pnpm format:check`, `mise run check` (CI), console e2e in T2.
- The trip scenario above passes in CI (scripted) and is run live with `pnpm demo trip`.
- By hand: chat with `trip-desk`, approve both invoices, open each member run from its page.

## After T4: a public server (Skiplagged, in place of Kiwi.com)

Kiwi.com reports no version, which a manifest requires. Skiplagged takes its place, with two additions it needed: fixed
arguments (it offers hidden-city fares unless told not to) and a longer time for a slow read (a search took 7 to 8
seconds). See `docs/mcp.md`. Not yet asked of the live model.
