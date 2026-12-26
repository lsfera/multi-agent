# Scaling out: a control plane and a worker plane, every component a cluster

Written 2026-12-24, from Luca's requests of that day:

- "we should be able to scale horizontally, define load balanced resources, add concurrency capped by tenant/job";
- "we need to scale at two different level. The control plane, including our infrastructure, and the worker plane,
  where multiple jobs can scale horizontally up to a limit";
- "every component in our architecture should be a cluster/a load balanced component";
- "can we lower the memory footprint?";
- Kubernetes is deferred for now, and what runs without it is to be "without swarm or k8s". Where else it runs, on
  which cloud and for whom, is [deployment-plan.md](deployment-plan.md).

A design, of which S1 to S5 are built. The decisions at the end are open unless they say otherwise. Items marked
[Unverified] are not confirmed. Each iteration is its own branch from `main`, merged when CI is green.

| Iteration | Plane | Status |
|---|---|---|
| S1 Limits on runs, per tenant and per job | worker | done 2026-12-24 (#104; [jobs.md](jobs.md#how-many-runs-at-once)) |
| S2 Several workers of one tenant, safely | worker | done 2026-12-24 (#105; [jobs.md](jobs.md#several-workers-of-one-tenant)) |
| S3 Our own services on hosts that are all alike, behind a balancer | both | built 2026-12-24 ([hosts.md](hosts.md)) |
| S4 Postgres and Temporal as clusters | control | built 2026-12-25 ([hosts.md](hosts.md#postgres-and-temporal-on-the-control-hosts)) |
| S5 Worker hosts: tool servers on each | worker | built 2026-12-25 ([hosts.md](hosts.md#tool-servers)) |
| S5, second half: pools, a number for more hosts, workers only while there is work | worker | built 2026-12-26 ([hosts.md](hosts.md#workers-only-while-there-is-work)) |
| S6 Telemetry as a cluster | control | |
| The Kubernetes chart and its test in CI | both | deferred; D4 of [deployment-plan.md](deployment-plan.md) |

## The two planes

| | Control plane | Worker plane |
|---|---|---|
| What it does | takes events and people's requests, decides, keeps the record | runs the agents: model calls and tool calls |
| Grows with | events, people, runs started and reported | runs at work, and how long their calls take |
| Belongs to | the platform: every tenant shares it | a tenant: each has its own workers and tool servers |
| Its limit | what the clusters can carry | what we set: a maximum for each tenant and each job |

They meet in two places only. The control plane puts a run on its tenant's queue, and a worker reports back to the
API.

**The rule: no component runs as a single copy.** Each is one of four kinds, and the kind says what a second copy is
good for:

| Kind | How it works | A second copy brings |
|---|---|---|
| **balanced** | equal copies behind one address | more capacity, and survival |
| **pulling** | equal copies that take work from a queue; the queue does the balancing | more capacity, and survival |
| **elected** | one copy works, the others stand by and take over | survival only |
| **on each host** | one copy on every host, which works for that host only | what the host brings |

So a cluster is not always more capacity. The component where that matters is Postgres: all its writes go to one copy,
so it grows by a larger machine, or by having less to write.

The rule is for a deployment. A developer's machine and the tests keep their single stand-ins (`docker-compose.yml`).

## What it runs on: hosts that are all alike

Without Kubernetes and without Swarm, nothing decides which container goes on which host. So nothing should have to:
**every host of a group runs the same containers**, started by Compose from the same file. A group grows by a host.
When a host is lost its work goes to the others, and nothing has to be started somewhere else.

| Group | What each host runs | Least |
|---|---|---|
| control | gateway, console, API, webhooks and A2A, Temporal, sign-in, collector; on own machines also Postgres, etcd and HAProxy | 3 |
| worker (a **pool**; there may be several) | installer, box, the issuer of tokens for tool servers, one worker for each tenant of the pool that is at work, the tool servers granted to them | 2 |

- **The balancer** asks each host whether it is ready (`/readyz`) and sends nobody to one that is not. In a cloud it
  is the cloud's. On own machines the gateways share one address, which moves to another host when its own is lost.
- **A new release** goes to one host at a time, drained first. In a cloud a new machine takes the old one's place; on
  own machines a command does it host by host. The database's migration runs once before, as a job of its own
  (`MIGRATE=only`, which exists).
- **A small installation** has one group of three hosts for both, the API and the webhooks in one container, and one
  Postgres for the platform and Temporal. It is the cheapest that survives the loss of a host
  ([deployment-plan.md](deployment-plan.md)), and it is split in two groups when it grows. *Con:* tool servers then
  run beside the control plane.

Two other ways were looked at:

| | **Hosts all alike** (recommended) | Each cloud's container service | Docker Swarm |
|---|---|---|---|
| Own machines and all three clouds | one design | none for own machines, three for the clouds | one design |
| Tool servers and their limits | as today, on each host | the limits differ, and so does the program that starts them | one limit moves to the whole host |
| A lost host | the others go on; a cloud adds a new one | the cloud's concern | its containers start again elsewhere |
| Cons | machines to patch and replace; grows by a machine, in minutes; every tenant at work has a worker on every host of its pool | see [deployment-plan.md](deployment-plan.md) | not wanted (Luca, 2026-12-24); tried that day, and it works |

## Control plane: every component

"Least" is the number of copies with which one host can be lost. On hosts that are all alike there are as many as
hosts, so three.

| Component | Kind | Least | Today | What is missing |
|---|---|---|---|---|
| Gateway (nginx) | balanced | 2 | one on each control host (S3) | nothing. In a cloud it sends to its own host's API only, as the balancer chooses the host; on own machines the one with the shared address sends to all |
| Console | balanced | 2 | one on each control host (S3) | nothing in it: static files |
| Console API | balanced, by `/readyz` | 2 | one on each control host (S3) | nothing |
| Webhooks and A2A | balanced, by `/readyz` | 2 | a copy of their own on each control host (S3) | nothing |
| Postgres, the platform's and Temporal's | elected | 3 | on own machines a copy on each control host (S4) | nothing; in a cloud, the cloud's |
| The election for Postgres (etcd) | elected | 3 | on own machines, one on each control host (S4) | nothing |
| The address of Postgres (HAProxy) | on each host | 3 | on own machines, one on each control host (S4), for Temporal too | nothing |
| Temporal | balanced; its copies share the runs out | 3 | on own machines, one on each control host (S4) | nothing there; in a cloud to be tried (D5) |
| Sign-in | balanced | 2 | the operator's own provider; Dex only in development | nothing of ours: no installation runs a sign-in of ours |
| Telemetry collector | balanced | 2 | one | nothing: it keeps no state |
| Trace store (Jaeger) | balanced, on a store that is a cluster | 3 | one, in memory: a restart loses the traces | a store (S6) |
| Object store (Garage) | a cluster of its own | 3 | one, and no code uses it | leave it out until something does |

What is not a service needs a place that every copy sees: **settings and secrets** come from Postgres (the `postgres`
providers exist) or from files that a host fetches when it starts, and **specs, catalogs and policy** go into the
images of a release, not onto a volume that hosts would share. Commands that a person runs (`author`,
`temporal-access`, `platform-config`) have nothing to scale.

- **Webhooks apart from the console's API.** The same image, run as a container of its own that only `/hooks` and
  `/a2a` are sent to. A flood of events then does not hold up the console's calls. No code changes: every instance
  serves both ports already.
- **Postgres**: in a cloud, the cloud's own, with a standby in another zone. On own machines three copies with
  Patroni, which elects the one that writes. It needs two small clusters of its own: etcd (three copies), where the
  election is held, and HAProxy, the one address that leads to the elected copy. *As built:* one on each control host, for the
  containers beside it, so that no address of its own has to move.
  - A write is confirmed once a second copy has it (`synchronous_mode`), as the audit and the run record must not lose
    a line. *Con:* every write waits for the network between two hosts.
  - A takeover takes 18 to 25 s (measured, three times). Meanwhile the API says it is not ready, and runs keep asking for
    about three minutes, as they do when it restarts.
  - No pooler in transaction mode in between: the locks and the live updates need a connection of their own.
  - A lock ends with its connection, and since S4 the work under it stops with it. Before, it went on, and after a takeover a
    second instance could have done the same work at the same time.
- **Temporal**: three copies of the real server. The number of history shards is chosen once and can never be changed:
  512, the usual start.
  - *As built, against the first design:* its tables are in the platform's Postgres cluster, not in one of its own. A
    second one is three more copies to watch, to back up and to restore, and a copy of both would never be of one moment: a
    restored run could be known to one and not to the other. *Con:* Temporal's load is on the same disk as approvals. An
    operator for whom that is too much gives Temporal a Postgres of its own, elsewhere.
- **The operator's own.** Each of these may be a service the operator already has (a managed Postgres, Temporal Cloud,
  a company's sign-in): the platform knows an address and a credential, not what is behind them.

## Worker plane: every component

| Component | Kind | Least | Today | What is missing |
|---|---|---|---|---|
| Workers | pulling, from their tenant's queue | 2 for each tenant at work | one | the fix for two versions (below) |
| Installed tool servers | on each host: a worker calls the one beside it | 2 for each tenant | built (S5) | |
| Installer | on each host | 2 | built (S5) | |
| Tokens for tool servers (Dex) | on each host | 2 | one | nothing: a closed tool server can reach only its own host's, and that is where its callers get their tokens |
| Box (one model step) | on each host; keeps no state | 2 | optional, one | running it so |

Model providers, tools hosted by their publisher, other platforms' agents and the databases that agents query are not
ours to run.

### Up to a limit: runs at work (S1)

A limit on how many runs are **at work** at once, for a tenant and for a job, however the run was started. A run over
the limit is kept and waits its turn.

| Limit | Set by | Where | Absent |
|---|---|---|---|
| tenant | the platform's operator | `concurrentRuns` of the tenant in `scopes.json` | no limit, as today |
| job | whoever writes the job; a manager admits it | `concurrentRuns` in the job | only the tenant's |

- **What counts.** A run that is `running`. One that waits for a person (an approval, an answer) uses nothing and
  gives its place up. When the person answers, it goes on at once and does not queue again, so the limit can be passed
  for a moment. A team counts once, as its lead's run, and not while all its members at work wait for a person.
- **Waiting for a turn.** A new status, `queued`, shown in the console as such, and it can be stopped like any run.
  The oldest goes first; one whose job is full does not hold up the others.
- **Where it is decided.** The run's workflow asks the control API for its turn before its first step. That covers
  every way a run starts, schedules included, which Temporal starts without asking the API. While it waits, a run uses
  no worker. A schedule that skips overlapping starts sees it as the run under way.
- **How it is counted.** One transaction in Postgres, under a lock for the tenant, counts and grants. So the limit is
  exact with any number of API instances, workers and hosts. When a run ends or starts to wait, the API grants the
  next turn and tells that run. A run also asks again by itself, every 30 s at first and then less often, in case it
  was not told.
- **If the API is away**, a run's first question is tried for about three minutes, as its first report always was, and
  then the run fails. Once it waits, it waits on. It never starts without an answer.
- **A full queue.** Above 1,000 waiting runs for a tenant, webhooks and A2A calls are refused (429), and so is a
  person.
- **What stays.** A webhook's `maxConcurrent` still refuses, and still counts the runs that wait for a person: it is
  part of a released format.

It needs a column for a run's job and an index (a migration); an A2A call now reads only its own job's unfinished runs.
The new step in the workflow goes behind `patched()`, with a recorded history. `concurrentRuns` in a job may be left
out, so the author formats stay `v1beta1`.

*Not taken:* Temporal's own fairness between jobs (`fairnessKey`). It shares a backlog out and sets no ceiling, and a
server of one's own needs a setting for it. It can be added later.

### Several workers of one tenant, safely (S2)

What two workers do whose agents differ, for seconds after a change in the console and for minutes in a rolling update,
was tried before it was changed. The agent flipped between the two versions every few seconds, and with it the
admission, the schedule and the audit trail. A step that landed on the other worker parked its run, and a run of an
agent just made in the console could fail with "unknown agent".

- **A step looks for a worker with its run's version**, and so does a run's start. A worker without it says so before
  it does anything. The step is asked for again, five times at once and then every 2 s for a minute, and only then is
  the run parked. A run stopped meanwhile ends as stopped.
  - From the first miss on, the steps of that run no longer go straight back to the worker that has the workflow
    (Temporal's eager dispatch), as every try would land on the same wrong worker: 33 of 33 did.
  - *Con:* a run whose workflow sits on the worker with the other version takes a second or so longer for each step (20 s
    over 14 steps). It ends with the update.
  - *Con:* when no worker has the old version any more, the runs still under way on it are parked, as before, only a
    minute later. After a change in the console that is within seconds. In a rolling update it is when the last host is
    updated, and it takes the runs that wait for a person above all. A worker could read an old version from the API,
    which keeps them all ([jobs.md](jobs.md#versions)); not built.
- **The version that a worker began to serve last counts.** Each registration says for how long the worker has served
  its version, and the database counts back from its own clock, so the clocks of the hosts do not matter. A worker with
  an older version is told so and goes on with the runs that have it.
  - A registration that is long on its way makes a start look later than it was. The same worker's next one, 15 s later,
    corrects it: each worker process gives itself a name for that. Without it a new version could count as the older
    one for as long as the other host was not updated, as a test under load showed.
  - If nobody announces the newest version for a minute (its host was taken away), an older one takes over.
  - *Con:* a host that restarts on the older version in the middle of an update began last, so its version counts until
    it is updated too. The job's admission is stale and its schedule off for that long, and both come back by themselves.
  - A worker of before this says nothing, and then the last word counts, as it did, until a new one speaks.
- **How much a worker takes on**: a setting, `WORKER_STEPS`, the number of calls at once (100, the SDK's default, as
  before).
- **Less memory for each worker**: its image starts Node with `--max-semi-space-size=2`, a smaller space for new
  objects. A busy worker then takes 317 MB instead of 429. *Con:* 7% more processor time, of which it uses little. The
  API's image does not: it would save some 25 MB with nothing to do and nothing clear under load, and answer 7% fewer
  requests a second.

### Hosts that follow the work (S5)

- **The queue is the balancer, for tool servers too.** A step is taken by a worker on some host, which calls the tool
  server beside it, on the closed network it has today. So nothing in how a server is confined changes. If one is down
  on a host, the worker there leaves the call to one on a host that has it up. *Built so, and not as first planned (that
  the worker stops taking steps), as its other calls and its model's need no tool server.*
- **More work, more hosts.** The operator gives a pool a smallest and a largest number of hosts. In a cloud its group
  of machines grows and shrinks between them by a number that the API gives: the runs at work of the busiest tenant, a
  team's members included, divided by `WORKER_STEPS`, as a run makes one call at a time. *Built: the number, over
  OpenTelemetry, as each cloud's groups can follow what its monitoring has. That a group follows it is D5's.*
  A host that goes finishes the calls it has begun first (two minutes at most, as now). On own machines a person adds a
  host, and until then runs wait their turn.
- **The limit is on runs, not on workers.** A job's runs spread over all hosts of the pool, up to its `concurrentRuns`
  and its tenant's, however many hosts there are.
- **Pools.** A tenant names its pool in `scopes.json`. Several tenants share one, or a tenant has one alone and so
  machines of its own.
- **Workers only where there is work.** Memory is what a worker host is paid for: each tenant's worker takes 241 MB
  with nothing to do and 317 MB with 100 runs under way (measured, with the setting of S2). For 20 tenants that is 5
  to 6 GB on every host, most of it for tenants that are doing nothing. So the installer on each host starts a
  tenant's worker when the tenant has runs, and stops it after some quiet minutes. One starts in about half a second.
  - The memory needed then follows the tenants at work, not all tenants.
  - It also has to start when an agent was changed, as the worker is what registers an agent's new version.
  - *Con:* the first run after a quiet time waits for the start, and the installer must hear of work from the API.
  - *Built so:* the installer asks every 2 s while a worker sleeps, and every 10 s while it runs. The API answers from the
    runs on record, and else from Temporal, which says how much waits in the tenant's queue: that is how a schedule's
    run and an answered approval are known. Temporal's count is up to 5 s old.
  - The container stays on its machine, stopped. So `release.sh` needed no change for it, and starts each worker once.
  - A worker is stopped only when it says itself that it has nothing left to try, such as an agent whose source has no
    key yet.
  - *Not taken:* to have the API start the workers. It would need a way into every machine's Docker, and the installer
    has one already.
- **Shared by a tenant's jobs.** All jobs of a tenant use the same workers. A job with workers of its own is possible
  (a queue for the job), but they stand idle whenever it does.
- **A tool server's database** is prepared by a command run inside the Postgres container. A worker host has none, so an
  entry that wants one is refused there. No entry in the catalog does.

## What was measured

**Memory**, of the images as they ship (built five days before), in MB, one run of each:

| Part | Nothing to do | 100 runs under way | Afterwards |
|---|---|---|---|
| Worker, as it is | 273 | 429 | 429 |
| Worker, with the smaller space for new objects | 241 | 317 | 303 |
| API (its load: 1,000 requests a second, not runs) | 198 | 279 | |
| API, with the smaller space for new objects | 171 | 267 | |
| Temporal, the real server, 512 shards | 254 | not measured | |
| Collector | 48 | not measured | |
| Sign-in (Dex) | 14 | not measured | |

- A worker's memory hardly depends on its runs: under 1 MB for each. It is Node with Temporal's SDK (about 107 MB),
  the workflow's sandbox (60 MB), and our own code and its libraries (the rest).
- It hardly uses a processor either: 0.5% of one with nothing to do, and 18 ms for a run with a scripted model that
  answers briefly. Real answers are longer [Unverified: how much more].
- Tried without much effect: another setting of the memory allocator, a smaller heap, fewer workflows kept in memory.
- *Not taken:* one process for the workers of several tenants. Each further one would take 60 MB instead of 241, but
  the process would hold the keys of all of them.

The rest was measured on one machine (16 processors), 2026-12-24, mostly one run of each, so compare the rows with
each other, not with production.

**The platform's own code updated under way**: two workers of `main` replaced by two of S2, one after the other, and
back again, with 22 runs under way or started meanwhile. All 22 succeeded, one registration, the admission stayed, and
no workflow task failed.

**Temporal in copies**, sharing one Postgres; a model that answers at once, so that Temporal is what limits:

| Temporal servers | Runs per second, 2 workers (80 runs under way) | 4 workers (160 under way) |
|---|---|---|
| 1 | 11 | 6 |
| 2 | 21 | 23 |
| 3 | 17 | 27 |

- One server is the limit whatever the workers do, and does worse when pressed harder. Two carry about twice as much.
- The third adds little here, and by then Postgres uses two and a half processors: it is the next limit. Not waiting
  for the disk at each commit changed nothing.
- **As installed by S4** (2026-12-25; three machines in containers on that one machine, 512 shards, each commit on a second copy's
  disk, 10 s for each row): 22 runs a second with 2 workers (80 under way) and 23 with 4 (160 under way). Postgres used two
  and a half processors again, each Temporal about one and a half, each HAProxy half of one. One Temporal held up to 47
  connections to Postgres.

**Accepting webhooks**, 40 jobs, 80 events at a time, each API process with its own connections, Postgres not flushing
to disk, and Temporal its development server:

| API processes | With Temporal | Without starting the run |
|---|---|---|
| 1 | 560/s | 1,517/s |
| 2 | 636/s | 2,369/s |
| 4 | 627/s | 3,042/s |

- The API scales: twice the events with four processes, on one database. The development Temporal does not: it starts
  about 900 runs a second whoever asks.
- One job's events take turns, so more processes do not help it: 330/s with one, 241/s with four.
- With the limits of S1 built and none set, no slower than before, within what one run differs from the next: one job's
  events 276 to 332/s against 278 to 298/s, eight jobs' 472 to 573/s against 527 to 589/s (one process, 32 at a time,
  two runs of each).
- With a limit set, a question for a turn takes the database 0.6 ms while 1,000 runs wait and 300,000 have ended.

**Workers**: 200 runs under way, a model that takes 5 s to answer, three answers a run, the development Temporal:

| Workers | Runs per second | Typical time of a run |
|---|---|---|
| 1 | 6.5 | 30 s |
| 2 | 13.2 | 16 s |
| 3 | 13.3 | 16 s |

A worker takes 100 calls at once. With one worker the runs waited for room, with two they did not, so a third had
nothing to add. That is the number S5 follows.

**What a run costs the control plane**, from recorded runs: 85 to 183 events in Temporal and 12 to 29 steps. In a
refund with an approval 11 of the 21 steps are bookkeeping (reports and audit). Writing those together is the cheapest
way to make both databases carry more. S4 looks at it once the clusters are measured.

## Iterations

1. **S1, limits.** Tests on a real Postgres and Temporal: ten runs at once against a limit of three, started four
   ways, on two API instances; a run that waits for an approval frees its place; the API away and back; a killed run
   in the queue; runs recorded before this replay. The throughput above is measured again: no worse without a limit.
2. **S2, several workers.** Two generic workers of one tenant: an agent changed under way, and a rolling update; no
   run parked, one registration, one admission. The smaller memory setting, for the API too if it helps there.
3. **S3, our services on hosts that are all alike**: a Compose file for each group, the gateway, the shared address
   for own machines, content in the images. In CI with three throwaway Docker daemons as hosts: one is killed while
   runs are under way. No request fails after its first retry, no run is lost, and S1's limits hold.
   *Built 2026-12-24:* [hosts.md](hosts.md), `deploy/hosts`. The three machines were released in 40 s and the address moved
   in 3 s. A model call on a lost worker was made again only when its 2 minutes were over; since 2026-12-25 the worker
   gives a sign of life during the call, and it is made again after 30 s.
4. **S4, Postgres and Temporal.** The same test now kills the host with the elected Postgres: nothing
   confirmed is lost, and every run goes on. Temporal measured again with 512 shards.
   *Built 2026-12-25:* [hosts.md](hosts.md#postgres-and-temporal-on-the-control-hosts), `CLUSTERS=on`.
   - After a kill another copy of Postgres wrote within 18 to 25 s, and the API was ready again some seconds later. Every
     request succeeded when tried again, and every run ended well.
   - Found on the way: when Postgres restarted while the API held a lock or a transaction, the API's process ended. And a
     tool call or a model call used up its three tries within a second when the API could not record it, which parked the
     run. Both would have shown with one Postgres too. Now the API stays, and a step waits for it
     ([run-record.md](run-record.md)).
   - Temporal hands steps to the workers of a lost machine until it notices, each lost for up to 30 s. It now asks every
     10 s who is still there, not every minute.
   - Bookkeeping steps stay as they are: three hosts carry 23 runs a second (above), some 80,000 an hour, and what limits
     them by then is Postgres. Writing them together is for whoever comes near that.
5. **S5, worker hosts.** Built: the installer on every host, with a status for each. Tried on three machines: a tool
   server and its installer stopped on one, then a machine lost, and every run succeeded.
   *Second half, built 2026-12-26:* pools, the number that a group of machines follows, and workers that stop while
   there is nothing to do. A machine left its pool and joined it again under load, and no run was lost. With its worker
   asleep, a run on one machine asked for its approval 5 s after it was started. Left for D5: that a cloud's group
   follows the number by itself.
6. **S6, telemetry**: two collectors, and Jaeger on a store that is a cluster (its makers recommend OpenSearch), or
   the operator's own.

S1 comes first: it is of use with one copy of everything, and more workers without it only let one job flood the rest
faster. S2 comes before S3, as two workers are not safe without it.

**What it costs to run**, before the first tool server: 7 containers on each control host, 11 on own machines, and 4
on each worker host with one tenant. With three control hosts and two worker hosts that is 29 in a cloud and 41 on own
machines.

## Decisions for Luca

1. **Do tenants share worker hosts?** Decided (Luca, 2026-12-26): yes, in a pool, with a pool of its own for a tenant
   that asks. *Con:* a worker host holds the credentials of every tenant of its pool, those for tool servers too, so who
   breaks into one has them all.
2. **Do a tenant's jobs share its workers?** Decided (Luca, 2026-12-26): yes, as today, with `concurrentRuns` for each
   job. *Con:* a job that uses up a worker's memory slows its neighbours, and one worker holds the keys of all jobs of its tenant.
   Another tenant has workers of its own, with a memory limit each.
3. **Over the limit: wait or refuse?** Decided (Luca, 2026-12-24): wait. A refused schedule or click is work somebody
   has to do again. *Con:* a new status, and a run may start later than its time.
4. **Do runs that wait for a person count?** Decided (Luca, 2026-12-24): no. They use nothing, and with one approval
   forgotten a job with a limit of one would stand still. *Con:* the limit can be passed for a moment when people
   answer.
5. **Who sets a tenant's limits?** Decided (Luca, 2026-12-24): the operator, in `scopes.json`, as they protect the
   other tenants. *Con:* a change is a reviewed change in git, not a click.
6. **Rate limits** (events a minute) are counted by each instance, so N instances let through up to N times as many.
   Recommended: leave it, and limit at the gateway; the limits on runs are exact. *Con:* the number in a job is not
   the real one. A shared count costs one more write for each event.
7. **Do workers start only when there is work?** Decided (Luca, 2026-12-26): yes, as an idle one takes memory for every
   tenant on every host. *Con:* one more thing that must work before a run starts.
8. **What runs the containers?** Decided (Luca, 2026-12-24): neither Swarm nor Kubernetes. For customers who have
   Kubernetes, D4 of [deployment-plan.md](deployment-plan.md) adds it later.
9. **Go instead of TypeScript?** Decided (Luca, 2026-12-24): stay with TypeScript. The same bare Temporal worker took
   30 MB in Go and 173 in TypeScript, with nothing to do. But memory is a small part of the bill, and policy checks,
   approvals and audit would all be written again. To look at again, for the worker only, when the memory of workers
   costs more than a second language: some $4 a month for each busy tenant on three hosts [Unverified: assumes 100 MB
   for a whole worker in Go].

## Limits

- One job's webhook events still take turns, a few hundred a second.
- Postgres takes its writes on one copy. Past what one machine can write, Temporal has Cassandra as an option, which
  spreads writes [Unverified: how to move]; the platform's own database would need a design of its own.
- One region: three hosts near each other. The loss of the site is a restore from a backup, which no plan covers yet.
- The model provider's own limits are not managed here. A limit on runs keeps a tenant under them only roughly.
