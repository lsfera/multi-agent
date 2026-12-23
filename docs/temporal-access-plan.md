# Temporal access: a tenant's worker reaches only its own runs

Written 2026-12-23, from the gap the review left open ("Known gaps" in [jobs.md](jobs.md)). All six decisions were accepted
as recommended the same day. Items marked [Unverified] are not confirmed. Each iteration is its own branch from `main`,
merged when CI is green.

| Iteration | Status |
|---|---|
| T1 A namespace per tenant | built 2026-12-23 |
| T2 Credentials, checked by the server | built 2026-12-23 |
| T3 Setting it up, and moving an installation | built 2026-12-23: [temporal-access.md](temporal-access.md) |

## Context

The control API and every tenant's worker connect to Temporal with an address and nothing else, and share its `default`
namespace. Each tenant has its own task queue (`<TASK_QUEUE>.<tenant>`), but that only says where work goes: Temporal
does not check who asks. The control API is strict about tenants (a credential each, Cedar on every route), and all of
that is passed by when a worker speaks to Temporal directly.

So whoever controls one tenant's worker, or anything else on that network, can do this to another tenant's runs:

| What | Why it works today |
|---|---|
| **Approve a write nobody approved** | A run acts on the `approval` signal it receives, and the approval's id follows from the run id and the step. Our own tests approve runs this way. The audit then names whatever approver the signal gave. |
| **Start a run whose writes need no approval** | A start may carry `approvalWaivers`. The other tenant's own worker carries the run out, with that tenant's keys, and the API takes its reports, since the run is on that tenant's queue. |
| **Read** its prompts, tool arguments and results | They are in the run's history. |
| **Stop, or take over, its work** | By ending runs, deleting schedules, or polling its queue. |

Policy still holds inside a run (the hard cap, the forbids), and a tool that always needs approval because its server
cannot tell a repeat is never waived. The approval itself is what can be forged.

This matters when tenants, or the people who run their workers, do not trust each other. With one tenant, or one team
running every worker, it is a risk of the network only.

## What was tried

On a real server (`temporalio/server:1.32.3`, SDK 1.28) with Temporal's own authorizer on and a signed token per tenant,
in throwaway containers, on 2026-12-23:

| Tried | Result |
|---|---|
| No credential | starting a run and describing a namespace are refused; `getSystemInfo` still answers |
| acme's token (`write` on acme's namespace) in its own namespace | starting, signalling, schedules and a worker all work |
| acme's token in globex's namespace | describing, reading a history, signalling, ending, listing and starting are refused, and a worker does not start |
| A token with the role `worker` only | refused: a worker needs `write` |
| One token with `write` on both namespaces, as the API would hold | works in both |
| The authorizer on, without the `internal-frontend` service | the server does not start: its own system workers are refused |
| The same with `internal-frontend` configured and started | a schedule fires and its run completes |
| A worker's token expires | the worker says nothing and goes on "running", but gets no work |
| The token is renewed on the live connection (`setApiKey`) | work resumes with no restart; a run handed over while it was expired finished 10 s later |

From the server's source at 1.32.3: a permission is a role (`read`, `write`, `admin`) on **one namespace or on the whole
system, never on a task queue**. So the authorizer does nothing for tenants that share a namespace. The two are not
alternatives: a namespace per tenant is what the authorizer can guard.

## Options

| | How it works | Drawbacks |
|---|---|---|
| **A. A namespace per tenant, with Temporal's own authorizer** | each worker's credential opens its tenant's namespace only | a namespace and a credential to set up per tenant; Temporal advises this for a small number of tenants ([most teams stay under 50](https://docs.temporal.io/best-practices/multi-tenant-patterns)) |
| **B. One namespace, with an authorizer of ours** | our Go code decides per queue and per run | our own build of the server to keep up to date; not possible on Temporal Cloud; it must also look inside what a worker sends when it completes a task, which is where child runs and signals are |
| **C. A Temporal server per tenant** | the network keeps tenants apart | the strongest, and the most to run: a server and its database each |
| **D. Leave it** | workers are trusted, NetworkPolicy keeps others out | none of the table above is prevented: a worker has to reach Temporal to work |

**Chosen: A.** It uses only what Temporal ships, works the same on a self-hosted server and on Temporal Cloud, and
needs no change to the workflow's code.

## Design

### A namespace per tenant
- `TEMPORAL_NAMESPACE` on the API and the workers is a pattern: `agents-{tenant}` gives `agents-acme`. On Temporal Cloud
  the account goes at the end (`agents-{tenant}.a1b2c`). Without `{tenant}` it is one shared namespace, and the default
  stays `default`, so development, the demos and most tests do not change.
- Tenant names have no rule today (any text in `config/scopes.json`). With `{tenant}` in the pattern, a name must be
  lower-case letters, digits and hyphens, checked at start. Only the tenants of `scopes.json` have a namespace: for any
  other, nothing is started. A misspelt `{tenant}` is refused at start, as it would be one shared namespace.
- `RunController` takes the tenant wherever it takes a run or a job (`isOpen`, `kill`, `deliverApproval`,
  `deliverMessage`, `scheduleStates`, `setSchedulePaused`), and holds one client per tenant. Every caller already knows
  the tenant.
- Schedules are reconciled per tenant, over every tenant in `scopes.json`, so one whose last job is gone has its
  schedules removed too. One tenant's namespace that does not answer does not stop the API from starting or keep the
  other tenants' schedules from being set; that tenant's are tried again every minute. The person whose change it was is
  told when it is their own tenant's that could not be set.
- Queues keep their names. Platforms that share a server use different patterns (`supply-a-{tenant}`).

### Run ids, which namespaces make worse
Temporal keeps a run id unique within a namespace. Today that means across tenants, and #85 relies on it: the first
report of a run is taken if Temporal has the run on that tenant's queue. With a namespace each, acme's worker could start
a run in **its own** namespace under the id of globex's next scheduled run (`job-<job>-<time>`, easy to guess) and report
it first. The API would record it as acme's, and refuse globex's real run. (Reproduced on a real server in T1's tests.)

So the API also checks the id itself. An id made for a job names it (`job-`, `run-`, `hook-`, `a2a-`, `test-`, then the
job, then a time, a random part or a digest of fixed form), and a job has one tenant: a first report is refused when the
job is another tenant's. A team member's id starts with its lead's, so it is held to the same. The other ids
(`trial-`, `replay-`) end in a random part and cannot be guessed.

### Credentials
- The credential is the secret named `temporal`, read through `SecretStore` like the others (`SECRET_TEMPORAL`, or a file
  named `temporal`). It is sent as a bearer token, which is what both a self-hosted server (a signed token) and Temporal
  Cloud (an API key) take. The name is reserved: `scopes.json` may not list it for a tenant's own use.
- **Worker:** `write` on its tenant's namespace. **API:** `write` on each tenant's namespace, `admin` on none.
- `TEMPORAL_TLS` (`on` or `off`) and `TEMPORAL_TLS_CA` (the file of a private authority). A credential goes over a
  connection without TLS only when `TEMPORAL_TLS=off` says so, for a server on the same machine. Over TLS the server must
  be addressed by name: the client library does not take an IP address, so such a setting is refused at start.
- **Renewal:** both read the secret again every 30 seconds (`TEMPORAL_CHECK_SECONDS`) and hand a changed one to the live
  connection. A file that is replaced is enough, with no restart. With `SECRETS_PROVIDER=env` a restart is needed. When
  the secret is gone or cannot be read, the last one is still used, and the log says so.

### Failing where it can be seen
- **Readiness:** the API asks with `describeNamespace` in place of `getSystemInfo`, which also answers a wrong
  credential. It is not ready when no tenant's namespace answers. When only some do not, it stays ready and logs which:
  those tenants' runs cannot be started or stopped, and one tenant's mistake does not take the others down.
- **Worker:** it asks about its own namespace every 30 s on the connection it works with, logs a refusal, and is not
  ready after three in a row. Without this an expired token is silent, as the trial showed. A worker that *starts* with a
  credential that is refused ends, as it does when Temporal cannot be reached.
- **Start in production:** with OIDC on, the API refuses to start without `{tenant}` in the pattern, a credential and TLS.
  It also makes one call **with no credential and expects a refusal**: a server without an authorizer accepts
  everything, so our settings alone prove nothing. A server that does not answer that call has refused nothing, and the
  API does not start either.

## Iterations

**T1. A namespace per tenant.** The pattern, the controller, the worker, the schedules and the run id check. No security
by itself, but all of the structure. Tests, on a real server with two namespaces: a run, an approval, a reply and a kill
each reach the right tenant; a schedule whose tenant has no job left is removed; a namespace that does not answer leaves
the other tenant working; an id naming another tenant's job is refused, for a run and for a team member's.

**T2. Credentials, checked by the server.** The secret, TLS, renewal, readiness and the refusal to start. `packages/testing`
gets a server with the authorizer on (the settings of the trial). Tests, with two tenants and real workers:
- acme's credential cannot approve, start, read, end or poll anything of globex's, and globex's run **still waits for its
  approval** after the forged one;
- acme's own run goes from start to an approved write, and its schedule fires;
- a worker whose token expired is not ready, and works again once the file is replaced;
- the API refuses to start against a server that accepts a call with no credential.

**T3. Setting it up.** A small command for a self-hosted server that makes a tenant's namespace and signs its token, and a
guide, `docs/temporal-access.md`, for both kinds of server: the server's settings (the same file the tests use, so it
cannot go stale), adding and removing a tenant, renewing and withdrawing a credential, and the move below. The chart
(P4 in [production-plan.md](production-plan.md)) then takes a credential per tenant beside `tokenSecret`.

The API does not create namespaces: that needs `admin` on the whole server. Adding a tenant is a deployment already
(`scopes.json`, a token, a worker), so this is one more step of it.

## Moving an installation

Runs and schedules do not move between namespaces. For an installation that is running:

1. Write down which schedules are paused: only Temporal knows, so all of them come back running at step 4 (unless the job
   says `startPaused`).
2. Take new work away: pause its schedules, close the hook port, and ask people to start nothing. Let the open runs end,
   or stop them.
3. **Delete the old schedules.** Left behind, they go on firing where no worker listens, or run every job twice while an
   old worker is still up.
4. Make the namespaces, change the pattern on the API and the workers together, and start them. The API sets the
   schedules again from the admitted jobs; pause the ones of step 1.

A run still open at step 4 is recorded as failed and left for a person to look at, as any run whose workflow is gone:
the API no longer finds it. The record, the audit and the admissions are in Postgres and stay.

## Limits

- **Inside a tenant nothing changes.** Whoever holds acme's worker credential can still approve acme's runs. That worker
  also holds acme's keys, so it could make the write without asking anyway.
- **The API's credential opens every tenant**, as its database already does.
- **A leaked token on a self-hosted server works until it expires**: Temporal cannot withdraw a single one, only the key
  that signed them all. On Temporal Cloud a key can be withdrawn by itself [Unverified].
- Histories are still readable to whoever runs Temporal. Encrypting them is a separate piece of work.
- Temporal's own web page needs a sign-in of its own once the authorizer is on. Not designed here.
- `run-job`, the demo command, reads results straight from Temporal, so it stays a development tool.

[Unverified], from Temporal's documentation or not looked into yet:
- Temporal Cloud was not tried. Its [service accounts](https://docs.temporal.io/cloud/service-accounts) can limit a key to
  one namespace, polling needs `write`, and [a key lasts two years at most](https://docs.temporal.io/cloud/api-keys).
- Cloud starts at [10 namespaces per account](https://docs.temporal.io/cloud/limits), raised on use or on request.
- Whether one Cloud address serves every namespace with one key. If not, `TEMPORAL_ADDRESS` takes `{tenant}` as well.
- Whether an identity provider of ours can put the `permissions` claim in its tokens, in the form Temporal reads.

## Decisions
All accepted as recommended (Luca, 2026-12-23).

1. **What keeps tenants apart.** A: a namespace per tenant with Temporal's authorizer (recommended). B: an authorizer of
   ours on one namespace. C: a server per tenant. D: leave it, if every worker is run by people the operator trusts.
2. **Which Temporal.** Self-hosted, Temporal Cloud, or not decided. The settings are the same. Recommended: build for both
   and prove it on the self-hosted server, the only one a test can start. If it is Cloud, the command in T3 is not needed.
3. **Where a self-hosted token comes from.** Recommended: signed by the operator, 90 days, renewed by replacing the file.
   Or the identity provider: no key of ours to keep, but see [Unverified] above. Or the control API, which would give a
   worker a token of an hour for its ingest token: the best against leaks, but the API then holds the signing key and must
   be up for workers to work. It can be added later without changing the rest.
4. **How far the API's credential reaches.** Each tenant's namespace by name (recommended): a new tenant needs a new
   token for the API. Or the whole server: nothing to renew, but it also opens whatever else runs there.
5. **Production without it.** Refuse to start (recommended), as for the database and the service tokens. Or warn: easier
   for an installation with one tenant, but easy to overlook in one with many.
6. **Moving.** Let the runs end, then switch (recommended). Or have the API and the workers serve both namespaces for a
   while: no pause, but more code that is used once.
