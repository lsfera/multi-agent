# Jobs: catalog, admission and triggers (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

A **job** is a workflow that can be started: an agent id plus fixed input. It is defined in git
(`tenants/<tenant>/jobs/*.job.json`, `TENANTS_DIR`) or written in the console (below).

A job file names its `tenant`, which must be the one whose folder it is in: the API does not start otherwise. A folder for a
tenant that `scopes.json` does not have is not read, and the API says so as it starts. (`JOBS_DIR` still names one folder with
jobs of any tenant; without `TENANTS_DIR` beside it, only that one is read.)

A job reaches people in three steps.

1. **Definition.** The job, and the agent it names, is deployed from git or saved in the console. Nothing can run or be
   scheduled yet.
2. **Admission.** A user with the `manager` role admits the job's **release** (below) to the catalog and assigns roles to
   three grants: **view** (see it), **run** (start it by hand), **edit** (pause or resume its schedule). The admission
   records who approved, when, the grants, the release and the keys in force.
   A manager may also **waive human approval for named write tools of scheduled runs** (Cedar `jobs/waive`, manager only).
   It applies to schedule-fired runs only, never to runs started by hand; it is recorded in the admission, the audit trail
   and each run (`approval.waived`), and it lifts nothing else: the tenant's amount cap (unless the tenant turned it off), classification and budget rules still deny.
3. **Use.** Runs are authorized by those grants through Cedar. There is no per-run approval. Writes inside a run still need a
   human approval wherever policy says so (unchanged, separation of duties included).

Another release (the definition, the agent spec or a source of tools the agent reads changed) makes the admission
**stale**: the job leaves the catalog and its schedule is removed until a manager admits it again. Staleness is checked when the API starts and after each admit, revoke, key
binding, integration change, and new or changed agent registration. If the check fails when an agent registers (Temporal
unreachable), the next registration retries it; workers repeat theirs every 15 s, which changes nothing unless the
version is newer ([Several workers](#several-workers-of-one-tenant)). Each API instance looks once more, a minute or two
after a change of its own, and after it starts: Temporal's list of schedules lags a little, so the schedule of a job that
is withdrawn within a second of its admission may not be found at once. Removing a schedule does not stop a run already under
way. [Unverified for several API instances: apart from the look after its start, each checks only after what it received
itself.]

A webhook's `maxConcurrent` counts a run from the moment it is started, and holds across API instances (they count and
start under one lock). It refuses what is over it; the limits of [How many runs at once](#how-many-runs-at-once) make it
wait.

For an **API integration** (a tool named `<integration>.<operation>`) a change means deleting it, or saving it with another
address, key or operation, description and sensitivity included. Saving the same definition again changes nothing.
For a **data source** of `db-catalog/` it means another `source.json`, or the tenant losing it in `scopes.json`; for a
**catalog server**, another reviewed entry, manifest or configuration, its grant removed, or its install failed (a grant
being installed again still counts). Those change with a
deployment, not in the console: the check runs when the API starts, and the job list shows them as they are when read.
Admit after the agent is registered: until then the API does not know what it reads, so the job turns stale when it
registers.

A job may name a `team` (from `config/scopes.json`). The admission also records which keys applied to the job; binding
another one makes it stale (see [config-scopes.md](config-scopes.md)).

## Releases

A **release** is the short list of exact versions a job runs as: the job's, its agent's and one per source of tools
the agent reads (an API integration, a data source or a catalog server, by id). It is kept under the hash of that list, like any version (below).

- For a lead agent, the release also holds each member of its team: the member's version and those of its sources.
  A member's run is held to them.
- The job list shows the release in force. A manager sends it back to admit it, so what is admitted is what was looked
  at: if something changed meanwhile, admission is refused (409) and nothing is recorded.
- Admission is also refused until a worker serves exactly the release: a console agent as written, each API as saved,
  each data source and catalog server as the control API has it.
  An agent written in git that no worker has registered yet is unknown to the API: its release holds the job alone, and
  turns stale when the agent registers.
- Every run of the job is given the admitted release: started by hand, by a schedule or by a webhook. A worker serving
  anything else does not carry it out: the run is `parked` with a `release` audit entry, before any model or tool call.
  The release hash is on the run and in its `versions` entry.
- An admission made before releases existed is stale: a manager admits once more. So is one made before releases
  held data sources and catalog servers (2026-12-15), when its agent reads one.
- A release does **not** hold the keys and database logins in force (a change of those still makes the admission stale),
  the grants, the waivers, or anything listed as not versioned below. The worker's own code and image are not in it, so
  two workers with the same release may still behave differently.

### The job's test

A job may say what the answer to its fixed input should hold:

```json
"test": { "expect": { "count": 6, "dates": "2027-08-15, 2027-10-04" } }
```

It is part of the job's version, so of the release, and the manager sees it before admitting. The console's job form has
the same fields.

**Test this release** (on the job, or `POST /api/jobs/<id>/test`; Cedar `jobs/test`, tenant admins and managers) runs
the release as a [trial](#trials) with the job's input, then compares the answer in the run record with `test.expect`
(the fields named, a comma separated list in any order). The result is kept with the release, append-only (table
`release_tests`): who, when, which run, and `pass`, `fail` with what did not match, or `would_write` when the agent
reached a write before answering. The job's card and the admission form show the latest test of the release in force.
A release is admitted whether or not it has a test, or passes it: the manager sees the result, nothing enforces it.
A job whose agent talks with a person is not tested this way: try it in Chat.

`pnpm --filter @agent-platform/worker demo-test` does the same from the command line, then admits the release if it
passed.

## Made in the console

A tenant administrator makes agents (**Agents**) and jobs (**Jobs**, then **New job**) from the same data a spec file and
a job file hold, stored by the platform (`DATABASE_URL`; without it, in memory and lost on restart). No review comes
before saving: the manager's admission is the check, and the admission screen shows the instructions, the tools and the
input. Operators and managers can read these definitions; only the administrator writes them (Cedar
`definitions/read|write`).

- A job can also come with an **agent pack** ([packs/README.md](../packs/README.md)). It is then named `<tenant>-<job>`, which
  is also its webhook's address (`/hooks/<tenant>-<job>`), and is admitted like any other. It cannot be changed or deleted
  by hand until the pack is detached, and an upgrade that changes it, its agent or its API is another release.
- Deleting a job takes away the keys bound to it alone.
- An agent may call only tools the tenant has: of its saved API integrations, which read (`GET`) or change something
  (anything else; policy asks a person before each call, [mcp.md](mcp.md)), the queries of its data sources and the
  tools granted of catalog servers, which may read or write ([mcp.md](mcp.md)). It has bounds: 20 tools, 25 steps, 8000 characters of
  instructions, an approval wait of 7 days.
- A job starts by hand, on a schedule, by a webhook, by another agent ([A2A](#called-by-another-agent-a2a)), or a mix. A schedule repeats on an interval (`1m` to `365d`) or
  at set times: a cron line with a timezone. The line is checked before saving against a strict subset (five numeric
  fields, `*`, ranges, lists and steps; no names, `?`, `L` or `@daily`; no day of the month that none of the chosen
  months has), so a line Temporal would refuse is not saved. If Temporal refuses a schedule anyway, the other jobs'
  schedules are still set and the API says which failed.
- A webhook (below, `push`) takes events as Stripe sends them or as signed CloudEvents, of one event type, with the
  fields it copies into the run input (up to 20, each a string, number or boolean). Its secret is a name the tenant's
  webhooks may use (`hookSecrets` in `scopes.json`, [config-scopes.md](config-scopes.md)), checked when saving and
  again at each event; the value is in the secret store. An agent that talks with a person cannot have a schedule or a
  webhook.
- An id is used once: a job id across git and all tenants, an agent id within its tenant. Where a file and the console
  clash, the file wins.
- **Edit** saves it again under the same id (`PUT /api/definitions/agents/<id>`, `PUT /api/definitions/jobs/<id>`):
  a new version, so a new release. The admission of every job that uses it goes stale and its schedule is removed until
  a manager admits it again. Saving the same content changes nothing. The id cannot change. An agent cannot be deleted
  while a job uses it, and deleting a job removes its admission and schedule. Earlier versions stay. Files in git are
  changed in git.
- The generic worker ([agent-spec.md](agent-spec.md)) picks up a saved agent within seconds. Until then the job cannot
  be admitted.

## Trials

A tenant administrator can **Try** an agent made in the console (`POST /api/agents/<id>/try` with `{ input }`; Cedar
`agents/try`) before any job or admission. A trial is a run like any other, with the administrator as requester, listed
under Runs and marked `trial`, with one difference: it stops at its first write.

- Reads go out for real, with the tenant's keys. Policy is still asked about the write, so a denial still shows as one.
- At the first write the run records the call it would have made (`would_write` in the [run record](run-record.md)),
  calls nothing and ends `succeeded` with outcome `would_write`. Nobody is asked to approve it. The worker's last gate
  (`core.callTool`) also refuses a write in a trial, so this holds twice.
- A trial tries the version the administrator saw: if the worker serves another by the time it starts, the run is
  parked. Before then the API refuses it ("the worker has not picked up this version yet").
- An agent that talks with a person needs a first message; the trial then goes on in Chat, as any conversation.
- [Unverified] A sandbox target for writes (for example a payment provider's test mode) would let a trial go past the
  first write. Not built.

## Tests kept from runs

A tenant administrator can keep a finished run as a test of its agent (**Keep as a test** on the run page;
`POST /api/runs/<id>/tests` with `{ id, name, expect }`; Cedar `tests/write`). A run can be kept when it ended with an
answer, or when it was a trial that stopped at a write.

- The test holds the run's input, each tool's answer (the last attempt of each step), what the person said in a chat,
  and the approvals given or refused. It also holds what the end must hold: fields of the answer, or the arguments of
  the write the trial stopped at, each `equals`, `same_items` (a comma separated list in any order) or `contains`. The
  console proposes them from the run; the administrator edits them. Fields that are objects cannot be checked.
- Running a test (`POST /api/agents/<id>/tests/run` with `{ tests?, times }`, `times` from 1 to 5, the console uses 3;
  Cedar `tests/run`, tenant admin or manager) starts a trial per test and time, against the version the worker serves.
  The model is live. Tools are answered from the recording, matched by tool and arguments (the nth identical call gets
  the nth answer). A read the recording does not have ends the run with outcome `unrecorded` and fails the test, naming
  the call; a write it does not have is held as `would_write`, as in any trial. Policy is still checked; an approval
  is answered as it was, and what the person said is said again. Nothing reaches an API: the worker's last gate
  (`core.callTool`) refuses every call in a test run.
- Results (`GET /api/agents/<id>/tests`, Cedar `tests/read`) are for the version served: the latest five runs of the
  test's current version against it. A new agent version starts with none. A job's card shows the agent's tests against
  the release, and the admission screen says when they have not all passed; they are not required to admit.
- A test is a version (kind `test`, under the hash of its content) and its runs are kept in `test_runs` (append-only,
  migration 14). Keeping it again under the same id makes a new version; a changed test is not another release.
  Removing a test (or its agent) removes the pointer; its versions stay.
- A test holds whatever the run read, customer data included, and nothing can be erased while the tenant is here. Whoever may read runs
  (approver, operator, tenant admin) may read it.
- [Unverified] A replay only works while the agent makes the same calls with the same arguments: a changed prompt that
  words a query differently fails the test, which is the point, but may also be noise.

## Versions

Every agent spec, job, API integration, data source and catalog server the platform is given is also kept under the
SHA-256 of its content. A version
is written once: the database refuses to change or delete it. An id only points at the current one, so deleting it, or
saving something else under it, leaves the earlier versions readable.

- A version is kept when something is saved in the console, when a worker registers an agent with its spec, and when a
  manager admits a job (which is how a job from git, a data source and a catalog server get one).
- An admission records its release and the job, agent and source versions in it. Each run records them too, on the
  run and in a `versions` audit entry.
- A run is held to the agent and source versions it started with, at every step. A worker that has others says so before
  it does anything, and the step is tried again, by any worker of the tenant, for about a minute. If none has them by
  then, the run stops with `definitions_changed`: `parked`, or `escalated` when a write may already have happened. Start
  a new one. Runs that began before this existed are not held.
- To read one: `GET /api/definitions/versions/<agent|job|integration|data_source|catalog_entry|release|test>/<hash>`, and for every version of a name
  `/api/definitions/versions/<kind>?name=<id>` (a release is listed under its job's id). Content that no longer matches its hash is not returned.
- Not versioned: agents written as code (the refund example has no spec), policies, keys and bindings, scopes and the
  worker's own code. A catalog server's container image is pinned by digest in its versioned entry; what a hosted server
  runs is not versioned at all.
- Nothing can be removed, so a secret or personal data typed into instructions or a job input stays.

## Several workers of one tenant

A tenant may have as many workers as it needs, on as many machines: they share its queue. Give each the same settings
(`TENANT`, its `INGEST_TOKEN`, `TASK_QUEUE`) and the same specs and catalogs. Each takes on as many model and tool calls
at once as `WORKER_STEPS` says (100).

Their agents may differ for a while, when a new release goes to one machine after the other or when an agent was just
changed in the console:

- **The version that a worker began to serve last is the one that counts**: what the console shows, a manager admits and
  new runs start with. A worker with an older one says so in its log and goes on with the runs that have that version.
  When nobody has announced the newest for a minute, an older one counts again.
- **A run stays on its version.** Its steps go to a worker that has it, tried again for about a minute
  ([Versions](#versions)). Such a run may be a second or so slower at each step.
- **A run still under way when the last worker with its version is gone is parked.** So let runs end, or start them again
  after the update; those that wait for an approval are the likely ones. The same goes for a run whose agent was removed,
  also when it was the tenant's last. It can be stopped at any time.

## Triggers

- `manual: true`: a human with the run grant starts it. The human is the run's requester. A job whose agent talks with a
  person starts this way only ([run-record.md](run-record.md#chat)).
- `schedule`: Temporal Schedule, only while the job is admitted. `cron` (needs `timezone`) or `every` (`15m`, `2h`, `1d`),
  `overlap` (`skip`, `buffer_one`, `allow_all`; stated explicitly, `skip` avoids a pile of pending approvals), optional `startPaused`.
  Scheduled runs are requested by `schedule:<jobId>`. Pause state belongs to operators and survives a redeploy; re-admission
  after revoke creates the schedule again, with its initial state.
- `push` (webhook): only while the job is admitted, for jobs in git and jobs made in the console. A producer POSTs an
  event to `POST /hooks/<jobId>` on the hook port (`HOOK_PORT`, default 8788, always started). The secret is
  `SECRET_<name>` (and `SECRET_<name>_NEXT` while rotating), never in git. `format` says how events come:
  - `cloudevents` (default): a CloudEvent (structured JSON). Callers sign `${x-timestamp}.${body}` with HMAC-SHA256 in
    `x-signature-256: sha256=<hex>`. Declared fields are read from `data`.
  - `stripe`: an event as Stripe sends it, checked as Stripe says (`Stripe-Signature: t=...,v1=...`, an HMAC-SHA256 of
    `<t>.<body>` with the endpoint's `whsec_` secret, at most 300 s old). Declared fields are read from
    `data.object`.

  The event id is the idempotency key (a redelivery returns 202 with `duplicate: true` and starts nothing). Declared
  fields are mapped to the run input with type and length checks, everything else is dropped. Each hook has a rate limit (429 with
  `Retry-After`), a concurrency cap and a body size cap. Hook runs are requested by `hook:<jobId>` and get no approval waivers:
  every write waits for a human.
- `auto` trigger: dropped (Luca, 2026-12-13). Event-driven starts are the push mode in docs/job-input-modes.md.

## How many runs at once

A limit on the runs that are **at work** at the same time, however they were started. A run over it is kept and waits
its turn.

| Limit | Set by | Where |
| --- | --- | --- |
| a tenant's | the platform's operator | `concurrentRuns` of the tenant in `scopes.json` |
| a job's | whoever writes the job (a file, a pack or the console's form); a manager admits it | `concurrentRuns` in the job, from 1 to 1000 |

Both may be left out, and then nothing is counted. A change of the job's limit is another release. A run is held to the
limit of the job as it was when the run started, and to the tenant's as it is now.

- **At work** is a run that is `running`. One that waits for a person has given its place up; when the person answers
  it goes on at once, so a limit can be passed for a moment. A team counts once, as its lead's run, and not while all
  its members at work wait for a person.
- **Waiting** is the status `queued` ("waiting for its turn" in the console). The run that started first goes first; one
  whose job is full does not hold up the others. It can be stopped like any run. It uses no worker, and its audit log
  says `turn` when it had to wait. A schedule that skips overlapping starts sees it as the run under way.
- **How.** A run's first report is a question, `POST /internal/runs/turn`. One transaction under a lock of the tenant
  counts and grants, so the limit is exact with any number of API instances and workers. When a report frees a place,
  the API gives it to the next run and tells that run (the event `TurnGranted`, then the signal `turn`). A sweep looks
  again every 10 s, and a run asks by itself after 30 s, then after twice as long each time, up to an hour.
- **While the API is away** a waiting run waits on. One that has not been answered yet fails after about three minutes,
  as before. It never starts without a yes.
- **A full queue.** With 1000 of a tenant's runs waiting, a start that a limit applies to is refused: a person and a
  calling agent are told so, a webhook gets 429. A schedule's runs are still taken in, as Temporal starts them.
- **Cons.** A place is held by a run that has its turn also while no worker is there to go on with it. The time a caller
  gives a task (A2A) runs while the run waits. A job whose agent asks another job of the same tenant, over A2A, can wait
  for a run that waits for its place: with a tenant's limit of 1 that ends only when the caller's time is up.
- **Updating.** The API goes first, then its workers: a new worker reports and asks what an old API does not know, and
  its runs fail after about three minutes. Runs that an old worker carries out are counted but never wait.

## Called by another agent (A2A)

A job with an `a2a` block can be called by another agent, on this platform or another, over A2A 1.0 (JSON-RPC). It is
served on the hook port beside the webhooks. The plan and what is not built yet: [a2a-plan.md](a2a-plan.md).

```json
"a2a": { "clients": ["ordering"], "input": { "sku": "string" }, "ratePerMinute": 60, "maxConcurrent": 3 }
```

- **Who may call.** `clients` names service identities of the tenant, `a2aClients` in `scopes.json`
  (`{ "ordering": "<secret name>" }`); the token is that secret, sent as a bearer (`_NEXT` while rotating). The list
  is part of the job, so a manager admits it with the release. Cedar `a2a/call` and `a2a/follow` decide each call. An
  unknown job and a wrong token are both 401. In the console, the job form sets the clients, fields and limits.
- **Addresses.** Card `GET /a2a/<jobId>/.well-known/agent-card.json` (for the job's clients, admitted or not, so that
  a task can still be followed), calls `POST /a2a/<jobId>`:
  `SendMessage`, `GetTask`, `ListTasks`, `CancelTask`. No streaming or push. Set `A2A_PUBLIC_URL` behind a proxy, or
  the card gives the address the request came to. The version is `1.0`, whatever its patch number, in the header
  `A2A-Version` or in the address (`?A2A-Version=1.0`).
- **A call** starts a run of the admitted release, requested by `a2a:<client>`. A data part gives the declared fields
  (others are dropped); a job with one string field also takes a text part. The same `messageId` from the same client is
  the same task. A job whose agent talks with a person cannot be called. Refused: a file, a further message for a task
  (`taskId`), and a `contextId` of the caller's own, as each task has its own.
- **Waiting for the end.** `SendMessage` answers once the task has ended, with its answer, unless the caller asks for an
  answer at once (`configuration.returnImmediately`). It waits 50 s at most, counted from when the call arrived, as
  gateways and balancers cut a silent connection at 60 s; then the task is given as it stands (`working`) and the caller
  reads it again. A caller that sends `metadata.hops` is answered at once: platforms like this one do, and those from
  before 2026-12-29 give a request up after 20 s. A repeat of a task that is still working waits too. 100 calls at most
  wait in one API process, 20 of them of one client of a tenant; one more is answered at once, and so are those that
  wait when the API is told to stop. Before the answer of a wait the caller is looked up again: one that has lost its
  access meanwhile (taken off the job, or its token withdrawn) is told there is no such task, and if that cannot be
  checked it is given the task as it knew it, without the answer. A call passed on for a tenant that has moved ends when
  its caller goes away, and 5 s after the API is told to stop (503, `retry-after`; repeating it is safe).
- **Listing.** `ListTasks` gives a client its own tasks of that job, the latest status first (a task's status time is
  when its run ended, else when it started), filtered by `contextId` (the task's id), `status` and
  `statusTimestampAfter`. 50 a page unless `pageSize` says 1 to 100; answers only with `includeArtifacts`, and then 20
  a page at most. It says what is on record: a run that ended without reporting it stays `working` here until
  `GetTask`, the job's limit of runs going, or the sweep that asks about every run still going once a minute finds it.
  A page of a moved tenant's list over 1 MiB is not passed on: ask for a smaller `pageSize`.
- **The card** may be kept for a minute (`Cache-Control: private, max-age=60`, with an `ETag`; a moved tenant's
  comes without one), so a client taken off a job can go on showing the one it has that long.
- **Writes** wait for approval here, by a person of this platform. A called run gets no approval waivers.
- **Task states.** Running or waiting for approval is `working`; then `completed` (with the answer), `rejected` (a
  person or policy said no), `canceled` or `failed`. The task's status message is our own word for it, so
  `escalated` or `parked` is not lost. A client reads and cancels only its own tasks, also once the admission is gone; taking it off `clients`, or
  removing `a2a` from the job, ends that access. A run that ended without reporting it is `failed` (`escalated`).
- **Bounds.** `metadata.hops` (1 if absent) is refused above 3, and the run starts that deep; `metadata.maxTokens` lowers
  the run's token limit, never raises it. Rate and concurrent runs are limited per job (the rate is counted in
  each API process, the runs in the store). Reading is limited too, for each client of a job in each API process:
  `ListTasks` 60 a minute, `GetTask` 600, each counted apart from the other and from new messages. A call over a rate
  is told `busy: rate limit: try again shortly`, and the same call later may be taken. A refusal that is only for now, a
  rate or any other, comes with the protocol's code for invalid parameters (`-32602`): the prefix `busy: ` is what says to
  try again. A `SendMessage` that names a task (`taskId`) reads it first and counts as a `GetTask`. `CancelTask`, a
  repeated message and the card are not held to a rate.

## Asking a peer

An agent asks another platform's job with `delegate`, as it asks a member of its team. A task the peer's policy refused
comes back `denied`, one a person there said no to `rejected`.

Platforms that share a Temporal namespace (as the two of `pnpm demo supply` share the devcontainer's) need their own
`TASK_QUEUE`, and their own `SCHEDULE_SCOPE` on the control API: reconciling schedules deletes those of its own scope
that no job wants. Set the scope before the platform has schedules: after a change, those made under the old one keep
firing and are no longer shown or removed here, so delete them in Temporal.

Each tenant's runs can be in a Temporal namespace of their own: `TEMPORAL_NAMESPACE=agents-{tenant}`, the same on the
control API and on every worker, makes it `agents-acme` for acme. The namespaces are made beforehand, one for each tenant
of `scopes.json`. When the two sides are given different settings, runs start where no worker looks and stay `running`.
Without the setting all tenants share `default`. Runs and schedules do not move when it changes. Setting this up, adding
a tenant and moving an installation are in [temporal-access.md](temporal-access.md).

What keeps one tenant's worker out of another's namespace is Temporal itself, when it checks who calls. The control API
and each worker then have a credential, the secret named `temporal` (a signed token): a worker's for its own tenant's
namespace, the API's for every tenant's. It is sent over TLS (`TEMPORAL_TLS`, `TEMPORAL_TLS_CA`), and one that is replaced
in the secret store is taken up within 30 seconds, with no restart when the store is `file` or `postgres`. With sign-in
through OIDC the API does not start without all of this, or on a Temporal that answers a caller with no credential.
Development and the demos have none of it.

- **A peer** is reviewed in git, `peer-catalog/<id>/peer.json` (`PEER_CATALOG_DIR`), or added by a tenant admin in the
  console (below): the card's address, the skill it must offer, the name of the secret with our token, what the model is
  told, a classification, a capability and a timeout. In git all are required but the secret
  ([peer-catalog/README.md](../peer-catalog/README.md)). A peer with no secret is asked without a token: no
  `Authorization` header is sent. One with a secret whose value is missing is not asked at all.
- **A tenant has one of git** when `scopes.json` lists it in `peers` and permits its secret, if it has one, for the
  card's host in `apiKeys`. The token goes to that host and no other, over TLS unless the host is this machine or in
  `REST_INTERNAL_HOSTS`.
- **Added in the console** (Remote agents). A tenant admin gives the address of an agent's card, has it read, picks a
  skill and saves; from then on the tenant's agents may name it. Nobody writes its capability: it is `<id>.ask`. A
  tenant has 50 at most. A peer of git wins its id where the tenant has it, and no new one can take the id of any in
  `peer-catalog/`. Its secret is one that `apiKeys` permits for the card's host: that is checked when it is saved, before
  a card is read and whenever the tenant's peers are listed, so one the operator takes back leaves the peer unusable, and
  never asked without it. Saving one again is another release, and one an agent names cannot be deleted. The platform
  stores them (`peer_definitions`), they move with their tenant, and a worker takes up a change with no restart.
- **What an address nobody reviewed may reach.** The card and every call of a peer added in the console reach nothing
  inside the network: no loopback, private, link-local or cloud-metadata address, by name or by number, judged on the
  address connected to at each connection; no plain http; no redirect is followed. A host in the worker's
  `REST_INTERNAL_HOSTS` is excepted from the first two. A card is read up to 256 KB and an answer up to 1 MiB. Peers of
  git are called as before.
- **Reading a card** is done by a worker of the tenant (the workflow `readCard`, which is no run), never by the API, and
  sends no task. It answers the agent's name, what it says it does and its skills, shortened, or why not, in the
  platform's own words. The audit has the host and the secret's name. Saving needs no reading: the worker checks the
  skill at each call.
- **The call.** It is JSON-RPC over HTTP, to the origin of the card and no other: no other binding of A2A is spoken,
  whatever a card offers. The task is sent as data when the model wrote a JSON object, else as text, then read until it ends,
  waiting 1 s, 2 s, 4 s and so on up to 5 minutes (a hundredth of its timeout, when that is more; a day is the most).
  A peer is asked to answer at once and not when the task has ended. Its answer is data, as a member's is: the first
  data object among its results, or else other data there (a list, a word, a number), as `{ "data": ... }`, or else
  its text, as `{ "text": "..." }`. A peer may answer with a message and no task: that is its answer, read the same
  way. The record holds what was asked and what came back.
- **Sent once.** Not every peer knows a repeat from a new request, so a send whose answer is lost ends the run
  `escalated`. A peer of ours that is at a limit says `busy`, having started nothing, and is asked again until the
  timeout.
- **Fail closed.** A peer that is not reached, fails in a way it does not explain, or takes longer than its timeout ends
  the run `escalated`; it is told to stop. So does a peer that asks for input, at once: no agent here can answer, so the
  question is put on the record for a person, and then the peer is told to stop. One that asks for a sign-in
  (`auth required`) is waited for, as it may get one from someone over there and go on. Stopping our run stops its task,
  which is then on record too: as the peer says it ended, when that was read or it answers the stop with it,
  `cancelled` when it is at work still and took the stop, and `escalated` when it refused or did not answer, as what it
  did is not known. A remote agent of the console whose address leads inside the network is sent nothing: that task is
  `denied`, the agent is told so and goes on, and the worker's log says why. A trial stops before asking. An agent with peers may hold no
  `restricted` tool, and neither may any of its team.
- **Policy** decides each peer asked, by its classification and capability. A member of a team cannot have peers.
- **Versions.** The peer is part of the release, so a change to it makes a job's admission stale, and the admission
  lists where the agent sends tasks. What the other platform does behind its address is not pinned.

## Scheduled input: pull and push [Unverified, awaiting Luca]

Luca: scheduled input can be in pull or push mode, and pull mode needs connectors to be developed or adopted. Today a job has
fixed input only. Reading: **pull** = the agent fetches its own work from a connector when the schedule fires (for example the next
unassigned ticket); **push** = a producer hands the run its input (an event, a queue item, an inbound call).

## Known gaps

- Roles are the platform's four (`approver`, `operator`, `tenant_admin`, `manager`), not custom per-catalog roles or per-user ACLs.
- A manual start needs the agent to be registered. Workers register theirs at startup (`POST /internal/agents`, ingest token) and repeat it every 15 s, for the tenant in `TENANT` (default `acme`). A worker's ingest credential is tied to its tenant (`INGEST_TOKENS`), so it cannot register an agent for another; agents are not unregistered when a worker stops, only when a tenant admin forgets them.
- Scheduled input is fixed. Work that changes per run must come from a connector the agent calls.
- Admission is per definition, not a staged review: there is no draft/diff view for the manager yet.
- A person with both `tenant_admin` and `manager` can write a job in the console and admit it: no separation of duties
  is enforced between the two.
- The console shows the release in force and the admitted versions, not a name's history or what changed between them.
- On a Temporal that does not check its callers ([temporal-access.md](temporal-access.md) sets one up that does), whoever
  reaches it can signal, start or read any tenant's run. On any, whoever holds a tenant's own worker credential can
  approve that tenant's runs.
- "This job id is already taken" tells a tenant administrator that another tenant uses the id.
