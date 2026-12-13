# Jobs: catalog, admission and triggers (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

A **job** is a workflow that can be started: an agent id plus fixed input, defined in git (`jobs/*.job.json`, loaded with `JOBS_DIR`).
It reaches people in three steps.

1. **Deployment.** The definition (and the agent spec it names) is deployed from git. Nothing can run or be scheduled yet.
2. **Admission.** A user with the `manager` role admits the job to the catalog and assigns roles to three grants:
   **view** (see it), **run** (start it by hand), **edit** (pause or resume its schedule). The admission records who approved,
   when, the grants, and the hash of the definition (and of the agent spec, when the agent reported one), of the keys in
   force and of the API integrations the agent reads.
   A manager may also **waive human approval for named write tools of scheduled runs** (Cedar `jobs/waive`, manager only).
   It applies to schedule-fired runs only, never to runs started by hand; it is recorded in the admission, the audit trail
   and each run (`approval.waived`), and it lifts nothing else: hard caps, classification and budget rules still deny.
3. **Use.** Runs are authorized by those grants through Cedar. There is no per-run approval. Writes inside a run still need a
   human approval wherever policy says so (unchanged, separation of duties included).

A change in git (definition, or agent spec) makes the admission **stale**: the job leaves the catalog and its schedule is
removed until a manager admits it again. Staleness is checked when the API starts and after each admit, revoke, key
binding, integration change, and new or changed agent registration. If the check fails when an agent registers (Temporal
unreachable), the next registration retries it; workers repeat theirs every 15 s. Removing a schedule does not stop a run
already under way. [Unverified for several API instances: each checks only after what it received itself.]

So does a change to an **API integration** the agent reads (a tool named `<integration>.<operation>`): deleting it, or
saving it again with another address, key or operation, description and sensitivity included. Saving the same definition
again changes nothing. Admit after the agent is registered: until then the API does not know what it reads, so the job
turns stale when it registers.

A job may name a `team` (from `config/scopes.json`). The admission also records which keys applied to the job; binding
another one makes it stale (see [config-scopes.md](config-scopes.md)).

## Triggers

- `manual: true`: a human with the run grant starts it. The human is the run's requester.
- `schedule`: Temporal Schedule, only while the job is admitted. `cron` (needs `timezone`) or `every` (`15m`, `2h`, `1d`),
  `overlap` (`skip`, `buffer_one`, `allow_all`; stated explicitly, `skip` avoids a pile of pending approvals), optional `startPaused`.
  Scheduled runs are requested by `schedule:<jobId>`. Pause state belongs to operators and survives a redeploy; re-admission
  after revoke creates the schedule again, with its initial state.
- `push` (webhook): only while the job is admitted. A producer POSTs a CloudEvent (structured JSON) to `POST /hooks/<jobId>` on
  the hook port (`HOOK_PORT`, default 8788, started only when a job declares `push`). Callers sign `${x-timestamp}.${body}` with
  HMAC-SHA256 in `x-signature-256: sha256=<hex>`; the secret is `SECRET_<name>` (and `SECRET_<name>_NEXT` while rotating), never in
  git. The CloudEvent id is the idempotency key (a redelivery returns 202 with `duplicate: true`). Declared `data` fields are
  mapped to the run input with type and length checks, everything else is dropped. Each hook has a rate limit (429 with
  `Retry-After`), a concurrency cap and a body size cap. Hook runs are requested by `hook:<jobId>` and get no approval waivers:
  every write waits for a human.
- `auto` trigger: dropped (Luca, 2026-12-13). Event-driven starts are the push mode in docs/job-input-modes.md.

## Scheduled input: pull and push [Unverified, awaiting Luca]

Luca: scheduled input can be in pull or push mode, and pull mode needs connectors to be developed or adopted. Today a job has
fixed input only. Reading: **pull** = the agent fetches its own work from a connector when the schedule fires (for example the next
unassigned ticket); **push** = a producer hands the run its input (an event, a queue item, an inbound call).

## Known gaps

- Roles are the platform's four (`approver`, `operator`, `tenant_admin`, `manager`), not custom per-catalog roles or per-user ACLs.
- A manual start needs the agent to be registered. Workers register theirs at startup (`POST /internal/agents`, ingest token) and repeat it every 15 s, for the tenant in `TENANT` (default `acme`). The ingest token is not tied to a tenant, and agents are never unregistered when a worker stops.
- Scheduled input is fixed. Work that changes per run must come from a connector the agent calls.
- Admission is per definition, not a staged review: there is no draft/diff view for the manager yet.
