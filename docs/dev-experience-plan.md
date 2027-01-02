# Plan: building real use cases smoothly (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

**Goal (Luca, 2026-12-14):** a smooth developer experience for solving real users' problems. Governance is in place:
policy, approvals, versioned releases, a record of every run. The loop of building, trying and fixing an agent is not.

**Measure:** at the end of each iteration, time the holidays and travel demos from "I have an API and a task" to "a
tested, admitted agent", and from "a user says an answer was wrong" to "a test that shows it".

**Order (Luca, 2026-12-14, on Claude's recommendation):** 1 and 2 first. Then 3 or 4, chosen by the first real user's
use case: private data means 3, SaaS APIs (Stripe, a CRM) mean 4. Then 5.

## Status

| # | Iteration | Status |
| --- | --- | --- |
| 0 | Push `feat/box-contract`, run CI, merge to `main` | done 2026-12-14 |
| 1 | Try before admitting | merged 2026-12-14 (`8a73d78`, CI green); a live run with Ollama still to do |
| 2 | Runs become tests | merged 2026-12-14 (`8d7e3b1`, CI green); a live run with Ollama still to do |
| 3 | The customer's data without code | merged 2026-12-15 (`f9b1645`, CI green); a live run with Ollama still to do |
| 4 | APIs as they are | merged 2026-12-14 (`a4d7009`, cap `e01d997`, CI green); a live run with a Stripe test key still to do |
| 5 | Start runs where users are | merged 2026-12-14 (`f3c64fb`, CI green); a real Stripe event still to do |
| 6 | Console UX (below) | merged 2026-12-15 (`1ab32f3`, CI green) |
| 7 | Console on `effect/ui` (below) | merged 2026-12-15 (`3ef0285`, CI green, run 49506274647) |
| 8 | Tenant isolation (below) | merged 2026-12-15 (`cb12b75`, CI green, run 49546216729) |
| 9 | Console UX, second pass (below) | merged 2026-12-24 (`e8c8518`, #92) |
| 10 | Help for writing agents with an AI assistant ([write-agents-with-ai.md](write-agents-with-ai.md)) | merged 2026-12-24 (`0ec76e4`, #93) |
| 11 | A user guide ([user-guide.md](user-guide.md)) | merged 2026-12-24 (`af9d90f`, #94) |
| 12 | The formats an author writes, versioned as a beta ([author-formats.md](author-formats.md)) | merged 2026-12-24 (`a5f21f5`, #95) |
| 13 | Tools in any language, Python first ([mcp-tools-plan.md](mcp-tools-plan.md)) | installed servers locked down: merged 2026-12-24 (`e0387aa`, #98); the kit for a tool: merged 2026-12-24 (`dea47d9`, #99); a first real tool, `due-date`: merged 2026-12-24 (`5134125`, #100), its image pushed and in the catalog |
| 14 | Scaling out: a control plane and a worker plane, every component a cluster, limits per tenant and job ([scaling-plan.md](scaling-plan.md)) | designed 2026-12-24 (#103), one decision open; S1, limits on the runs at work, done 2026-12-24 (#104); S2, several workers of one tenant, done 2026-12-24 (#105); S3, our services on hosts that are all alike, built 2026-12-24 ([hosts.md](hosts.md)); S4, Postgres and Temporal as clusters, built 2026-12-25; S5, tool servers on every worker machine, built 2026-12-25 (#120); its second half, pools and workers only while there is work, built 2026-12-26 |
| 15 | Deployment: scenarios, AWS, Google Cloud and Azure with and without Kubernetes, moving a tenant between a shared and its own installation ([deployment-plan.md](deployment-plan.md)) | designed 2026-12-24, four decisions open; D1 built 2026-12-24 (a signed release, and one machine with its own Postgres, Temporal and backup, and content by tenant); D2, own machines, built 2026-12-26; D3, moving a tenant, built 2026-12-25 ([hosts.md](hosts.md#moving-a-tenant)) |
| 16 | The user guide as a website beside the console, with pictures and a search (`apps/manual`) | built 2026-12-27 (#144); each page as Markdown too, for programs: 2027-01-01 (#160) |
| 17 | Dashboards, a tenant's and the installation's ([dashboards-plan.md](dashboards-plan.md)) | built 2026-12-27 (#132 to #134); the same numbers for a monitoring system of one's own (B4) only when somebody has one |
| 18 | A2A held against its own test kit, and agents elsewhere: two public ones in git, others added in the console ([a2a-plan.md](a2a-plan.md)) | merged 2026-12-29 to 2027-01-01 (#150, #151, #153, #157, #158); a job asked a public agent once, with a local model |

Update this table at the end of each iteration.

## Where it stood on 2026-12-15

Kept as it was written. What is left today is under [Next](#next-from-the-assessment-of-2026-12-15-in-order).

- On `main`, pushed, CI green: every iteration of this plan (iterations 1–5, last `f9b1645`), the console UX pass
  (`1ab32f3`) and the console on `effect/ui` with no React (`3ef0285`, run 49506274647), after the box contract, the
  run record and chat, the travel demo, tests in containers and a review of the whole solution (`67f703c`).
- What is left is running each demo live: Ollama reachable from the devcontainer (trials, kept tests, the staff agent),
  a Stripe test key (`SECRET_STRIPE_ACME`) and a real Stripe event through `stripe listen`.
- Behaviour that review changed: a development database holding agents, grants or integrations in an older shape
  answers 503 for them; internal endpoints answer 400 without `?tenant=`; with OIDC on the API refuses to start without
  real `INGEST_TOKEN` and `INSTALLER_TOKEN`.
- `video.webm` in the repository root is the Temporal demo the chat copies. Keep it out of git.
- Known problems, not yet fixed:
  - Whoever may read a run reads its content, rows from the staff database included ([run-record.md](run-record.md)).
  - Policy checks the amount the model sends; only an API that refuses a wrong price makes that safe. Stripe does not:
    there the approver is the only check on the price, under the tenant's cap (or none, if the tenant turned it off).
  - The run record cannot be changed through PostgreSQL but is not signed, and the ingest token can add to any run.

## 6. Console UX (2026-12-15)

Asked by Luca after the plan was done: "an iteration over the app to improve UX". Built on `feat/console-ux`:

- **Addresses.** Every page has one after `#` (`#/runs/<id>`, `#/chat?job=<id>`, `routes.ts`): a reload stays on the
  page, Back and Forward work, and a run can be sent as a link. Every run id in the console is a link to its page. The
  browser tab is named after the page. Signing in with OIDC comes back to the page asked for.
- **Start page** for tenant administrators and managers: the way from no tools to an agent that runs for others
  (tools, agent, trial, kept test, job, admission, real run), each step checked from what the platform holds, the next
  one marked; for managers, the jobs waiting for admission, changed ones first.
- **The menu** is grouped (work, building, governing), approvers see how many approvals wait, and each role lands on
  its work: Approvals, Runs, or Start.
- **Feedback.** "Run now" opens the run (Back returns to Jobs), and its page says it is starting until the worker
  reports it. Deciding an approval says what was done, with a link to the run. A run waiting for someone else's
  approval says so. Buttons are disabled while their call is under way. A disabled Save says what is still needed.
- **One way to confirm** what cannot be undone (`ConfirmButton`): every delete, removal and kill takes two clicks and
  disarms after five seconds or when focus leaves. "Remove from catalog" took one click before.
- **Lists.** Runs can be filtered (under way, waiting for approval, failed, trials) and searched; times read "3 min
  ago" with the exact time on hover. Pages say "Loading…" until their first answer, and empty lists say what fills them.
- **Browser tests run in the devcontainer.** Its Chromium cannot start (missing system libraries), so
  `apps/console/e2e/browser-server.sh` runs only the browser in Playwright's image, on this container's network.
  Checked with an older image than the script names (v1.65.1, the one on this machine, pointed at its browser build);
  the script's default, v1.66.0, matches `@playwright/test`.

## 7. Console on `effect/ui` (2026-12-15)

Asked by Luca after 6: "Move to effect-ui". The console is rewritten on `effect/ui`, the Elm-style UI framework in
effect 4.2.1 (experimental; its guide is `node_modules/effect/ai-docs/src/90_ui`). React is gone. Everything 6 built
is kept, and every browser test of 6 passes unchanged, but for one address the router writes (`#/` after OIDC
sign-in).

- **Reads** are `Query` services (`src/api/queries.ts`), one per answer, shared by a cache per signed-in session (a
  new sign-in starts an empty one). Each follows the topics the server announces (`src/api/live.ts`) and is read again
  every 30 seconds as a safety net; a run under way every 2 seconds.
- **Changes** are `Command` services (`src/api/commands.ts`). A change that took effect makes the queries of its
  topics stale at once. Every answer, of a read or a change, is decoded against the contracts' schemas; one that does
  not fit is an error the page shows, and its issue is logged to the browser's console.
- **Pages** are components in `src/pages/` and `src/run/`: their state is a Schema model changed only by messages, so
  what a page does is in its `update`. Forms keep what is typed in their model; they emit an event when they are done.
- **Addresses** are a `Route.union` (`src/routes.ts`) on the hash; pages that move on by themselves (Run now, Start
  trial, Start chat) push the run's address with `openRun`, so Back returns.
- **Tests:** unit tests for addresses and pages, live updates and the API client (a stand-in HTTP client, no server);
  a new browser test for a chat (whoever started it answers the agent's question beside its run). The contracts now
  name `SavedAgentSchema`, `ToolChoiceSchema` and `ApiIntegrationViewSchema`, which the pages take as props.
- **Cost:** the console's JavaScript is 552 kB (182 kB gzipped), one chunk; Vite warns above 500 kB.
- **Risk:** `effect/ui` is marked experimental, so a minor release of effect may change it.

## 8. Tenant isolation (2026-12-15)

From the assessment of 2026-12-15 (items 2 and 3 of its ten; the rest are listed under "Next" below).

- **A queue per tenant.** Runs and schedules go on `<TASK_QUEUE>.<tenant>` (`tenantQueue`, arc-runtime); a worker
  polls only its `TENANT`'s. `runtimeLayer` now needs `tenant`, and every core program that reads or calls something
  for a run (`startRun`, `checkPolicy`, `callTool`) refuses another tenant's with `WrongTenant` (not retried).
  *Con:* a tenant needs a worker of its own; a deployment that ran one worker for all must start one per tenant. Runs
  already waiting on the old queue `agent-runs` are not picked up.
- **A credential per tenant.** `INGEST_TOKENS=acme=..,globex=..` on the API; a worker's `INGEST_TOKEN` is its
  tenant's. Reports (`runs`, `approvals`, `agents`, bindings) must name that tenant; record and audit entries must
  belong to a run it reported, and a run's first report is refused unless Temporal has the run on that tenant's queue
  (ids can be guessed: a schedule's run is `job-<job>-<time>`); every read takes `?tenant=` of its own. With OIDC the single `INGEST_TOKEN` is not
  mounted. *Con:* one more value per tenant to deploy and rotate.
- **A run's status moves forward.** The store refuses a report that reopens an ended run or moves a run to another
  tenant (a late or repeated report is dropped with 200: the worker would only retry it). `startRun` now reports the run
  first (its start time is the first activity's schedule time, replaced by the workflow's own first report), so
  every record entry has a run to belong to.
- *Not done:* the tenant of a run is still taken from its input at start; a caller that can start runs for any tenant
  (the control API itself) is trusted.

## 9. Console UX, second pass (2026-12-24)

Asked by Luca: "When done review and improve the UX". Every page was read as each role, with a full tenant (28 agents,
18 jobs, 31 runs), on a wide screen, a narrow one and in the dark theme. What was wrong, and what is there now:

- **Deciding an approval.** The card names what would be done and for how much, says who asked and since when, and links
  to what the run did so far. With separation of duties on, one's own request says that somebody else has to decide it;
  before, the button was there and the API refused it. On a run's page the card comes first.
- **Agents are in one place.** The Agents page lists those made here and those from git, with a search, and says what
  each may use. Those from git were under Tenant settings, which now holds settings only. Forgetting one is on its card.
- **Keys.** The tenant's and the teams' come first; each job's are folded, with what the job has of its own. Slots are
  said in words beside their names. Choosing "as set above" takes a key away, so there is no separate button.
- **Runs** say what they are about and how they ended, can be narrowed to those that wait for a person, and one older
  than the list opens by its id.
- **Words.** Statuses, roles, amounts and cron lines read as words (`src/words.ts`), the exact value beside them where
  somebody has to match it.
- **Phones and keyboards.** No page scrolls sideways (seven did on a phone, and settings on a desktop); tables become one
  block per row, and the menu folds. A button skips the menu, each page has one main heading, and a problem is announced.
- **When the API is down** at sign-in, the page says so and offers to try again.

A manager still sees only the names of agents from git, as policy gives reading them to operators and tenant
administrators; what such an agent does is said with its job. Widening that is a policy decision.

## Next (from the assessment of 2026-12-15, in order)

The numbers are those of that day; what became of each was looked up on 2027-01-02.

1. Run the first user's path against real services. *In part:* it is one command (`pnpm demo`), and the holidays, travel and
   trip demos have run with a local model. Still to do: Claude's own API, and Stripe with a test key and an event of its own.
2. ~~Queue per tenant~~, 3. ~~credential per tenant~~ (iteration 8).
4. Limit who reads run content by data classification, and log reads of full content.
5. Erasable, tamper-evident record (a key per run, hash chain, retention).
6. Spending over time (a daily total per tenant and currency), and a model budget per tenant.
7. ~~Deployable~~: signed images and installations on Docker hosts are built ([hosts.md](hosts.md)). The Helm chart and the
   k3d tier are deferred (D4 of [deployment-plan.md](deployment-plan.md)).
8. ~~More than one API instance~~: built ([production-plan.md](production-plan.md)), but for the limits on requests a minute,
   which each instance still counts for itself.
9. Native adapters for the first customer's cloud (secrets, model service, group claims).
10. Per-tenant job ids, and `cedar authorize` cases: still to do. Separation of duties between writing and admitting a job:
    *in part*, a tenant admin writes and a manager admits, but whoever has both roles may admit what they wrote.
    ~~"DRAFT, untested" in the policy~~: gone (#90).
11. WhatsApp through Linq: designed in [whatsapp-channel-plan.md](whatsapp-channel-plan.md) (2026-12-15), not started.
12. Web search for agents: designed in [web-search-plan.md](web-search-plan.md) (2026-12-15), not started.
13. Orchestration (a lead agent and its team), with writes through MCP servers first: [orchestration-plan.md](orchestration-plan.md) (2026-12-16), built, and run once with a local model (`pnpm demo trip`).
14. Agents with skills (`SKILL.md`): [skills-plan.md](skills-plan.md) (2026-12-17). S1, the runtime for skills in git, and S2, the console, are built. S3 (moving the existing agents' instructions into skills) is left out: they are short.
15. Agents talking to each other over A2A: [a2a-plan.md](a2a-plan.md) (2026-12-17). Inbound (another agent calls an admitted job) and outbound (an agent asks a peer), the console for both and the supply scenario (`pnpm demo supply`) are built; since then, row 18 above.
16. Tools in any language, Python first: [mcp-tools-plan.md](mcp-tools-plan.md) (2026-12-24), decided; its
    three iterations (installed servers locked down, the kit for a Python tool, a first real tool) are built.
17. Scaling out: [scaling-plan.md](scaling-plan.md) (2026-12-24), built on Docker hosts (S1 to S5). It takes in 7 and 8 above.
18. Deployment: [deployment-plan.md](deployment-plan.md) (2026-12-24): D1 to D3 are built. Kubernetes (D4) and a
    first cloud (D5) are deferred by Luca.
19. Agent packs: [agent-packs-plan.md](agent-packs-plan.md) (2026-12-23), built.
20. A tenant's worker reaches only its own runs in Temporal: [temporal-access-plan.md](temporal-access-plan.md) (2026-12-23), built.
21. Workspaces, files that an agent keeps: [workspaces-plan.md](workspaces-plan.md) (2026-12-20), waits for Luca's approval.

## How to resume

1. Read this page, then `CLAUDE.md`, [run-record.md](run-record.md) and [jobs.md](jobs.md).
2. `git log --oneline -5` and `git status`, and compare with the status table.
3. One branch per iteration, from `main` (`feat/<name>`). Commit and push only when Luca asks.
4. An iteration is done when:
   - `npx dprint fmt`, `pnpm format:check`, `pnpm lint`, `pnpm -r typecheck` and `pnpm -r test` pass (Docker needed),
     and `pnpm --filter @agent-platform/console build` and both e2e suites pass (dev login, `E2E_MODE=oidc`);
   - the demo it touches has run live with Ollama, and a screenshot of it has been looked at;
   - its doc, this page's status and, if a rule changed, `CLAUDE.md` are updated.
5. Tests start real services in containers (`packages/testing`); never point them at the devcontainer's Postgres or
   Temporal. The model is scripted in tests, never a live key.

## Today's loop, and what slows it

1. Carol adds an API and writes the agent. Nothing can be edited: delete and make again.
2. The worker picks the agent up. Spec files need a worker restart.
3. Mia admits the job, Bob runs it, and everyone reads the run page.
4. To change anything, go back to 1. The job's `test` is only checked by `demo-test`, outside the platform.

Also: the demo keeps everything in memory and loses it on restart, a demo needs five processes, the generic worker
cannot use a database or a catalog MCP server, and API integrations fit only APIs that take flat JSON.

## 1. Try before admitting

**Goal:** the builder edits an agent and tries it, without a manager, an operator or a real write.

- **Edit.** Saving an agent or a job again under its id makes a new version (versions are already kept). The form opens
  with the current one. As today, a change makes an admission stale.
- **Try.** On an agent: an input (a first message for a chat agent) and **Try**. The run has `trial: true` in its input,
  no job, and the builder as requester. It appears under **Runs** marked as a trial. Cedar action `agents/try`, for
  `tenant_admin` [lean: the builder is the tenant administrator].
- **Writes in a trial:**

  | Option | Pros | Cons |
  | --- | --- | --- |
  | a. Stop at the first write: outcome `would_write`, the call recorded | Simple; nothing can go out | Steps after a write cannot be tried |
  | b. Answer the write with a made-up result | The whole flow runs | The model works on a fiction; the result shape must be invented per tool |
  | c. Send writes to a sandbox address of the integration (Stripe test mode, the travel API) | Real behaviour | Needs sandbox settings per integration (iteration 4) |

  Lean: a now, c with iteration 4. Enforced twice, like policy: the workflow does not call a write in a trial, and the
  last gate (`core.callTool`) refuses one.
- **The job's test, run by the platform.** **Test this release** on a job starts a trial with the job's input and
  compares the answer with `test.expect` (the comparison moves from `apps/worker/src/demo-test.ts` into the control API).
  The result is kept with the release: who, when, which run, pass or fail. Admission shows it. Lean: shown, not required.
- `demo-test` then uses that instead of its own comparison.

Where: `packages/control-api/src/service/definitions.ts` (update), `service/` (try, release test), `packages/arc-runtime/src/schemas.ts`
(`trial`), `workflow.ts`, `core.ts`, `packages/contracts` (outcome `would_write`: a contract change), `policy/`, console
(`AgentsView`, `NewJobForm`, `JobsView`, `RunPage`).

Temporal: the new branch depends on `input.trial`, which runs under way do not have, so their histories replay as before.
Checked by `agents/examples/refund/test/replay.test.ts`: a history recorded with the workflow from before trials
replays with the new one (and fails, as it should, when a command is added). Keep its fixture; add one when a workflow
change matters.

**Built (2026-12-14):** all of the above, with option a for writes and the test result shown, not required. Also:
`demo-test` admits a release only when its test passed; a trial of a version the worker does not serve is parked
before the model is asked. Not built: Try for agents defined in git (the API allows it; the console lists only agents
made there).

Tests: reads go out and the write does not (real Postgres and Temporal, as `conversation.integration.test.ts`); Cedar
allow and deny for `agents/try`; an edit makes the admission stale; a release test is kept as pass and as fail; e2e:
Carol edits an agent and tries it.

Not in it: an admitted job keeps running while its agent is being edited. The worker serves one version per agent, so
an edit stops the admitted release until a manager admits again (as a delete does today). Serving the admitted version
beside the newest is a later step.

## 2. Runs become tests

**Goal:** any run, good or bad, can be kept as a test of its agent. Tests run before admission, and a problem a user
reports becomes a test that shows it.

- **Keep as a test** on a run page (`tenant_admin`, Cedar `tests/write`). It keeps, from the run record: the input, what
  each tool answered and what the person said, in order. And what the answer must hold, proposed from the run's answer
  and edited by the builder: equal, the same items in any order, or contains.
- **Running a test** is a trial with `replay: <test>`. The model is live. Tools are answered from the recording, matched
  by tool and arguments; a call that is not in it fails the test and names the call. Policy is still checked, an
  approval is answered as it was, what the person said is said again, and nothing reaches an API.
- On the agent: its tests and **Run all**. On the admission screen: the results for this release.
- Tests are versioned under the hash of their content, like other definitions. They hold content, so they are read by
  whoever may read runs.

Decided while building it (Claude, following the leans; Luca may revisit):
- No separate check of which tools were called: a call the recording does not have already fails the test.
- A changed test is not another release.
- Each test runs `times` from 1 to 5; the console runs 3 and shows how many passed. Not required to admit.
- A test ends at an answer, or (kept from a trial) at the write it stopped at, and checks that write's arguments.
- In a replay, a read the recording lacks ends the run `unrecorded`; a write it lacks is held as `would_write`.
- Deleting an agent removes its tests (their versions stay).

Cons: model calls cost money with a paid model; content copied from runs cannot be erased (append-only).

Where (as built): migration 14 (`agent_tests`, `test_runs`) and the store, `service/tests.ts` and `agent-tests.ts`,
`arc-runtime` (the recording travels in the run input; the workflow answers from it through `replay.ts` and the
`replayTool` activity, and `core.callTool` refuses every call in a test), console (run page, agents, jobs).

Tests: matching (unit); a replay passes after the instructions change and fails on an unrecorded call, with no request
upstream (integration); e2e: keep a run as a test and run it.

## 3. The customer's data without code

- The generic worker serves database queries from `db-catalog` with a login per job (as the staff worker does) and the
  catalog MCP servers granted to the tenant (reads). The console offers their tools when an agent is made.
- **Hosted MCP servers** in the catalog: an entry with a URL instead of an image, and a key from the `SecretStore`. The
  same checks when connecting (name, version, input schema digest); nothing to install.
- Catalog manifests and query versions become part of a release. Today they are not versioned, and a manifest change
  does not make an admission stale.
- The staff example runs on the generic worker; its own worker program goes.

Open: the tools of Stripe's hosted server take a nested `parameters` object, which needs the mapping of iteration 4.

Built (2026-12-15), and what was decided on the way:

- Sources: an agent's tools come from saved API integrations, the data sources its tenant has in `scopes.json` and the
  catalog servers granted to it, each with an id and a version. A tool is served when exactly one source offers it; ids
  are unique across the three (an integration cannot take a data source's or catalog server's id).
- Releases hold the version of every source the agent reads, under the field that held integrations
  (`integrations`), so runs under way and stored admissions read as before. New version kinds: `data_source` (the
  source as read) and `catalog_entry` (entry, manifest, configuration and seed, hashed as a grant is).
- The control API and the worker each read `db-catalog/` and the catalog folder; a worker whose copy differs does not
  serve that source. Both must come from the same commit [Unverified: no deployment yet does that for us].
- Hosted entries: `hosted.url` (https, or http to this machine) and an optional `hosted.key` slot; granting needs the
  key bound, the grant is ready at once and removed at once; the installer never sees them. Only bearer keys: servers
  that sign in with OAuth (Stripe's) are not covered.
- The generic worker connects to catalog servers at their first call (`mcpCatalog`'s `lazy`): one that is down fails
  its calls, not the other agents, and needs no restart once it answers. A source that cannot be served at all (a
  hosted key not bound) leaves out only the agents that need it, and is tried again every 30 s.
- A hosted server's key binding is part of what a manager admits for jobs that read it (`jobBindingsHash`), so
  binding another key makes those admissions stale.
- A tool name is offered by one source only: granting a tool another source offers, or saving an integration that
  would offer a granted tool's name, is refused (409).
- A source counts toward a release when it offers a tool the agent names, the same rule on the API and the worker
  (before, an API integration also counted by the tool's prefix). A tool two sources offer is not offered in the
  console, an agent naming it is refused, and no worker serves it.
- A grant records that it was made for a hosted server (`hosted`), and that decides how it is removed: an entry that
  turned from installed to hosted has its container removed by the installer first.
- Admissions made before this, of jobs whose agent reads a data source or catalog server, are stale once deployed: a
  manager admits them again. Accepted: the staff and catalog agents ran only on the example workers until now.
- The staff example is now a spec in `agents/specs` and a test; its worker, `ask` command and launch are gone (the launch
  is now "Worker: generic (shop database)").

## 4. APIs as they are

- `PUT`, `PATCH` and `DELETE` as writes; form-encoded bodies (Stripe); a key sent as `Authorization: Bearer` or Basic.
- **Request mapping.** The administrator fixes some values and maps the model's flat arguments into nested fields
  (`line_items[0][price_data][unit_amount]` from `amount`). The model, policy and approvers keep seeing flat values, so
  Cedar and the approval card do not change. Alternative: lists and objects as arguments everywhere (`ArgsSchema`, the
  Cedar context, the approval card): a larger change.
- **Money.** An integration says the currency (fixed or an argument) and the scale (cents). Policy sees minor units and
  the currency; the baseline cap is per currency. Con: Cedar's `amount` changes meaning, and the refund example moves to
  minor units.
- **Answers.** An integration names the fields kept from an answer, as MCP manifests do, so a large answer stays under
  the 32 KiB limit and the model sees what it needs.
- **Sandbox address** per integration, for trials (option c of iteration 1).
- **Demo:** the travel invoice made in Stripe test mode with one call, a Checkout Session: one write, one approval, a
  real hosted payment page. [Unverified: its required fields.] Needs a Stripe sandbox key from Luca in `.env`, never in
  the chat.

Chosen while building it (Luca chose this iteration for a SaaS first user, 2026-12-14; the rest is Claude's, Luca may
revisit):
- **Request mapping**, not lists and objects as arguments: every body value is offered under a flat name, fixed, or
  left out; what the API needs must be offered or fixed. Cedar, the approval card and `ArgsSchema` are unchanged.
- **Money: scale in the mapping, not minor units in policy.** The agent, policy and approvers see units (dollars); the
  request sends them multiplied (cents), and a fraction of a cent is refused. So Cedar's `amount` keeps its meaning and
  the refund example is untouched. Con: policy still knows no currency; a limit per currency is not built.
- **The cap is a tenant setting** (Luca, 2026-12-14): `amountCap` in Tenant settings, 1000 by default, changed only by
  a tenant admin and audited. Workers read it at every policy check that moves money (`Limits`, `GET /internal/limits`),
  so a lower cap holds from a run's next call; one that cannot be read denies. A tenant admin may turn it off (Luca:
  opt-out), keeping the number; then approval is the only check on an amount. Policy rounds an amount up, so 1000.40 is
  over 1000 (it was rounded to the nearest). Not built: a cap per tool, per currency, or per day.
- **Answers:** `keep` names the answer fields the model gets; the server reads up to 1 MiB for such a tool.
- **Keys:** a header of its own, or `Authorization` as Bearer or Basic.
- **Sandbox address per integration: not built.** Stripe's sandbox is a key, not an address; a trial still stops at
  its first write.
- **Demo:** `demo-stripe.json`, a second agent and job, so the made-up invoice demo works without a key.
- [Unverified] Not tried against Stripe itself: no key here, and pulling Stripe's mock server image (`stripe/stripe-mock`)
  to test against was not allowed without Luca's say. The tests use a stand-in that reads the request as Stripe
  documents it.

## 5. Start runs where users are

- Console jobs get cron (checked before saving: a line Temporal refuses would stop every schedule) and webhooks (secret
  set through the `SecretStore`).
- Data kept between restarts in development: the demo launches use their own database (`platform_demo`) on the
  devcontainer's Postgres. Con: schedules are synced with the devcontainer's Temporal.
- One command per demo (`pnpm demo travel`) instead of five launch configurations [lean: keep the launches too].
- The worker picks up spec file changes without a restart.
- The seeded `payments.refund` approval gets a run, or goes.

Built (2026-12-14):

- **Console jobs** repeat on an interval or at set times (cron line and timezone), and can be started by a webhook.
  - Cron is a strict subset checked before saving (`cron.ts`). If Temporal refuses a schedule anyway, the others are
    still set and the API names the jobs that failed, then tries again on its next sync.
  - A console job's webhook secret must be in its tenant's `hookSecrets` (`scopes.json`), checked at save and at each
    event. An agent that talks with a person cannot have a schedule or a webhook.
- **Stripe events** start runs: `push.format: "stripe"` checks `Stripe-Signature` and reads fields from
  `data.object`. The travel demo's Stripe variant has a second agent and job, `travel-paid`, that book the flight once
  the page is paid; the travel API gained `POST /bookings`, one booking per payment.
- **The hook port is always on**, so a console job's webhook needs no restart.
- **`pnpm demo <holidays|travel|travel-stripe>`** starts everything and sets the demo up; data is kept in
  `platform_demo` (`--fresh`, `--memory`). The launches stay.
- **The worker re-reads spec files** every 5 s and keeps the last good set while a file is broken.
- **Sample data** (the `payments.refund` approval with no run) is seeded only with `SAMPLE_DATA=on`, which the browser
  tests set.
- [Unverified] No event from Stripe itself yet: a test signs one as Stripe documents it and follows it to the booking.

## Not in these iterations

- Deployment on AWS, Azure or GCP: planned apart, in [deployment-plan.md](deployment-plan.md).
- Each run isolated in production: the box exists ([box.md](box.md)) but is not deployed.
- Several control API instances (live updates are in-process).
- A signed audit trail and run record, retention, erasure.
- Custom roles per catalog, a draft and diff view for managers.
- Writes through MCP servers we did not write: MCP has no standard idempotency key.
- One approval covering several writes (a full Stripe invoice is four calls).

## Questions for Luca

1. Which use case does the first real user bring? It decides between iterations 3 and 4.
2. Iteration 1: writes in a trial, option a, b or c? Is a passing release test required to admit?
3. Iteration 2: may tests that hold customer content be kept without a way to erase them?
