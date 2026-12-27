# Production shape: several API instances, images, and a chart (design, 2026-12-18)

Phase 1a built; the rest is not. Covers items 7 and 8 of "Next" in `dev-experience-plan.md` (deployable; more than one API instance) and the
review item "production shape". Items marked [Unverified] are not decisions.

## Status (phased)

Defaults taken for the five decisions below, so work can start; **none is confirmed by Luca**, and each is cheap to
change before its phase: (1) per-instance rate limits behind an ingress limit; (2) spike the bundle first; (3) chart and
`stack.yml`; (4) installer on Kubernetes later; (5) a direct Postgres connection exists (`DATABASE_URL_LISTEN` names one
when `DATABASE_URL` goes through a pooler).

| Phase | What | State |
| --- | --- | --- |
| P1a | live updates across instances: `ChangeBus`, `PgChangeBus` (LISTEN/NOTIFY) | done |
| P1b | `Store.withLock` (Postgres advisory locks): the hook's count-and-start, A2A's per-job turn, the schedule reconcile; `DATABASE_POOL_MAX` (default 10) | done |
| P1c | one runner of each sweep at a time (`Store.withLockIfFree`: decisions, lost runs, events, pruning); the events nudge across instances (`ChangeBus.nudge`, same NOTIFY channel); refuse to start without Postgres and Temporal when OIDC is on | done |
| P2 | `/livez`, `/readyz` (API and hook port), worker `HEALTH_PORT`, shutdown that drains first (`DRAIN_SECONDS`) | done |
| P0 | spike: bundling the API and worker | done: bundle (b) works; `deploy/bundle/build.mjs`, `WORKFLOW_BUNDLE` |
| P3 | images, CI build, `stack.yml` | done; pushed and signed since D1 of [deployment-plan.md](deployment-plan.md) |
| P4 | the chart and NetworkPolicy | after Docker hosts: D4 of [deployment-plan.md](deployment-plan.md) |
| P5 | the k3d CI tier | with it |

Since this was written: delivery of domain events (`docs/domain-events.md`) added a dispatcher with a nudge (`edge/wake.ts`)
and four timers (decisions, events, pruning, lost runs). With several instances the nudge reaches only the instance that
wrote, so the timer finds the rest within 10 s; P1c makes the nudge cross instances through the same NOTIFY channel and
puts the timers behind the one-runner lock. Event handlers are idempotent by event id, so a second dispatcher is only
repeated work until then.

## Where it stands

- The API and the worker start with `tsx` from a checkout. The only image is the box. There is no chart; the k3d tier is a
  `mise.toml` task.
- The API keeps six things in its own process, so a second instance would be wrong in six ways:

| What | Where | With two instances |
| --- | --- | --- |
| Live-update fan-out | `edge/events.ts` `ChangeHub` | an event reaches only the console connected to the instance that wrote (**fixed in P1a**: `PgChangeBus`) |
| A webhook's limit of runs | `edge/hooks.ts` per-job `Semaphore` | each instance lets one more in |
| Calls of an admitted job (A2A) | `edge/a2a.ts` `turns()` | the same |
| Schedule reconcile | `service/core.ts` `SchedulesTag` | two reconciles race on create and delete |
| Sweeps (decisions, lost runs) | `edge/server.ts` `again(...)` | both run every tick: idempotent, but twice the work and racing |
| Rate limits | `edge/throttle.ts` `TokenBuckets` | each instance has its own bucket |

- Already safe: migrations (advisory lock; an instance older than the database refuses to start), the run report (moves
  forward only), approval delivery (audit written once), the write ledger (in Postgres).
- Not safe to ship: `MemoryStore` and the recording controller are the defaults. A deployment that forgets
  `DATABASE_URL` or `TEMPORAL_ADDRESS` starts, and its runs never run.
- Health: only the hook port answers `/healthz`, and it checks nothing. The worker has no endpoint.

## Part 1. More than one API instance (no new infrastructure)

Postgres is already required, so everything shared goes through it.

1. **Live updates: `ChangeBus` port.** `publish(tenant, topic)` and `subscribe`. The in-process one stays (tests, one
   instance). The Postgres one is `NOTIFY changes, '<tenant>:<topic>'` after the write took effect (where
   `withChangeEvents` publishes now) and one dedicated `LISTEN` connection per instance that fans out to its own
   streams. Events carry no data, so a lost one only costs a re-read: on reconnect the instance tells every subscriber
   "everything changed". The console's 30 s poll stays as the net.
   - *Cons:* `LISTEN` needs a session connection, so it does not work through a transaction-mode pooler (PgBouncer); the
     connection string for it is `DATABASE_URL_LISTEN`, defaulting to `DATABASE_URL`. About 8 KB payload limit: ours is
     under 100 bytes.
   - *Option not taken:* Redis or NATS. A new service for a payload this small.
2. **Locks: `Store.withLock(key, effect)`.** Postgres: a dedicated connection holding `pg_advisory_lock(hashtext(key))`
   for the length of the effect, released in a finalizer (and by Postgres if the connection dies). Memory: the keyed
   semaphore used now. Used by the three that need "one at a time across instances": the hook's count-and-start per
   job, `turns()` per job, and the schedule reconcile. The 10 s wait and the 409 on timeout stay.
   - *Cons:* a connection held for the work, so the pool needs room (`max` is 5 in tests; set it from instances ×
     concurrent hooks). A lock is per database, which is what we want: instances of one platform share one.
3. **Sweeps: one runner at a time.** Each tick does `pg_try_advisory_lock` on a session connection; the instance that gets
   it runs the sweep, the others skip. If it dies, Postgres releases the lock and another gets it at its next tick.
   Sweeps stay idempotent (they are), so two overlapping at a hand-over is harmless.
4. **Rate limits: leave per-instance, say so, and limit at the ingress.** The hook port is meant to sit behind a gateway
   that throttles it; the bucket is a second line. With N instances the real limit is up to N×. A shared counter would
   put a database write on every hook call [Unverified whether that matters: it is cheap next to starting a run].
   - Decision for Luca: accept N× (recommended), or a fixed-window counter in Postgres.
5. **Refuse to start without what production needs.** With OIDC on (the existing "this is not a demo" switch), the API
   refuses to start without `DATABASE_URL` and `TEMPORAL_ADDRESS`, as it already does for the service tokens. Since
   [temporal-access-plan.md](temporal-access-plan.md) T2 it also needs a Temporal namespace per tenant, a credential sent
   over TLS, and a server that turns away a caller without one.
6. **Rolling updates and migrations.** Today an old instance exits when the database is ahead. During a rolling update
   the old pods would restart-loop until replaced. Rule: a migration only adds (new tables, nullable columns, indexes);
   a release that removes something comes one release later. The old pods then run on the new schema. The check
   becomes a warning when only added migrations are ahead [Unverified: needs a flag on each migration].

Tests, first (real Postgres, as always): two `createApp`s on one database. (a) A write through A reaches a stream open
on B. (b) Ten events at once to the two hook apps for a job limited to three start three runs. (c) Only one of two
instances runs a sweep in a tick, and the other takes over when the first stops. (d) Two reconciles at once leave the
schedules as one would. (e) A lost `LISTEN` connection tells the streams to re-read.

## Part 2. Images

Four images and a content layer:

| Image | Holds | Notes |
| --- | --- | --- |
| `api` | control API and hook port | one process, two ports |
| `worker` | the generic worker | one Deployment per tenant (its own token and queue) |
| `console` | the built static site | same image everywhere: the OIDC settings come from the API's `/auth/config` |
| `content` | what the platform reads from disk: `config/`, `tenants/`, `agents/specs`, `skills/`, `db-catalog/`, `peer-catalog/`, `mcp-catalog/`, `packs/` | built from the operator's repository; not code |
| `box` | exists | |

- **Content is not baked into `api` and `worker`.** The API and every worker must hold the same copy (a worker whose
  skill differs from the API's does not serve it). Both start with an init container that copies the one `content`
  image's files into a shared read-only volume, and the paths come from the existing `AGENTS_DIR`, `SKILLS_DIR`,
  `TENANTS_DIR`, ... settings. A new copy is a new tag of `content`, so a content change is a rollout.
- **How the code gets into the image.** Open, so it starts with a spike (P0):
  - (a) *Checkout and `tsx`*: copy the repository, `pnpm deploy --prod`, run `tsx`. Simple, certain to work, large, and
    compiles TypeScript at every start.
  - (b) *Bundle with esbuild* as the box does: bundle our packages and keep third-party modules as they are. Small and
    fast. [Unverified] for: the Cedar WebAssembly module, Temporal's workflow bundle (it needs the workflow source, so
    build it at image time with `bundleWorkflowCode` and pass `workflowBundle`), and `effect/ui` in the console.
  - Recommendation: spike (b); fall back to (a) if one of those three costs more than a day.
  - **Result of the spike (P0): (b) works, and none of the three cost a day.** `deploy/bundle/build.mjs <api|worker> <dir>`
    makes one file for each, with everything inlined except Temporal's native worker and the Cedar module.
    - *API*: `api.mjs` is 7.1 MB. Started with only `@cedar-policy/cedar-wasm` in `node_modules` (13 MB), it served
      `/livez` and `/readyz` (ready: store and Temporal), and refused `/api/me` without sign-in.
    - *Cedar*: it loads by `require` at run time, so it stays a real package in the image. Nothing else is needed.
    - *Temporal*: the worker bundle is 5.7 MB. The workflow's code is built at image time with `bundleWorkflowCode`
      (2 MB, `workflow-bundle.js`) and the worker reads it from `WORKFLOW_BUNDLE` (`runWorker`'s `workflowBundle`; without
      it the worker bundles from source as before). A real workflow ran from it in the bundled worker, and the test
      `runs a workflow from code built ahead` breaks when the file is wrong. `@temporalio/worker` stays external: it
      has a native part, and with its dependencies it is most of the image (about 290 MB, of which core-bridge is 163 MB
      for every platform; keeping one platform's binary is [Unverified]). A checkout with `pnpm deploy --prod` of the
      worker was 454 MB, and compiles at every start.
    - *Console*: not part of this. It is a static Vite build already (`pnpm --filter @agent-platform/console build`), so
      the image for it is files behind a web server, and `effect/ui` needs nothing from this recipe.
    - *What the bundle breaks*: every path built from `import.meta.url` (policy, scopes, the catalogs, `AGENTS_DIR`)
      points into the bundle's folder. Each already has an environment setting, so the image sets all of them:
      `POLICY_DIR`, `SCOPES_FILE`, `CATALOG_DIR`, `DB_CATALOG_DIR`, `SKILLS_DIR`, `PEER_CATALOG_DIR`, `PACKS_DIR`, `AGENTS_DIR`
      (and `TENANTS_DIR`, for what is one tenant's). The API failed with "no scopes.json" until `SCOPES_FILE` was set.
    - *Build step*: the workflow's source imports TypeScript without extensions, so the build runs with `tsx`. The image
      itself has no `tsx`, no source and no compiler.
    - *Not measured*: start time against `tsx`, and the bundle's memory.
- Base image pinned by digest; non-root user; read-only root file system; no shell where (b) allows it. Images built in
  CI on every merge to `main`, tagged with the commit, with an SBOM and a vulnerability scan; the digest is what a
  release names.
- **As built (P3)**: one file, `deploy/images/Dockerfile`, with a target for each image: `api` (405 MB), `worker`
  (765 MB), `console` (91 MB, nginx running as nobody, the Vite build), `content` (copies itself to `/shared` and stops;
  it is the Node base plus the files, so it shares the API's layers on a node) and `gateway` (the dev stack's routes).
  - `api` and `worker` are the Node base (pinned by digest) with the bundle from `deploy/bundle/build.mjs` and a
    `node_modules` made by `pnpm deploy --prod` of two small workspace packages (`deploy/modules/api`,
    `deploy/modules/worker`: Cedar's module, and for the worker Temporal's native one), so the versions are the
    lockfile's. They run as `node` (uid 1000), start with `node` as process 1 (SIGTERM reaches it: both exited 0 on
    `docker compose stop`), and have no source, `tsx` or compiler. `policy/` is in the image (it must match the
    code); everything else is `/content`, through the `*_DIR` and `SCOPES_FILE` settings the image sets.
  - Not done: no registry push (since built: a signed release from `main`, [hosts.md](hosts.md#get-a-release)), no SBOM, no shell removal
    (the base has one; the box's `FROM scratch` recipe does not fit a native module), no read-only root file system
    (that is the chart's `securityContext`, and then P4 shows what needs a `tmp` volume). The bases lag the fixes of their
    own packages, so each build takes the newest ones, and leaves out npm, which nothing runs. Beside each bundle is the name
    and version of every package in it (`/app/bundled`), as a scanner finds none in one file.
  - `console` answers every address with a file or a 404, but for `/callback`, where the identity provider sends the
    person back: that is the page itself. It sends a Content-Security-Policy (scripts from its own files only, no frames),
    `nosniff` and a referrer policy. `connect-src` is open, because the provider's address is known only when the page
    asks the API for it: an operator who puts a gateway in front can narrow it there.
  - `deploy/compose/stack.yml` runs all of it on the local stand-ins (`up --build --wait`: Postgres, Temporal, content,
    API, worker, console, user manual, gateway on :8080) and `deploy/compose/stack-smoke.sh` checks it from inside its network:
    the console, the manual, `/auth/config`, a 401 on `/api/me` and `/api/events`, the hook port (`/hooks`, `/a2a`), and each
    process's own probes (the API on both ports, the worker). The worker came up ready with the repository's specs.
    It does not run an agent: that needs a model, which the stack does not have.
  - CI: the job `images` builds the stack, runs the smoke and scans its images with Trivy (`deploy/release/scan.sh`: HIGH
    and CRITICAL with a fix). What it finds is a warning on the change, and the workflow `watch` fails on it, each day for
    the last release. It was only reported at first: the console had 39 findings, five of them critical and four of those in
    nginx, and nobody had read the log. *Open:* whether a finding should also stop a change.
  - Docker-outside-of-docker note: a bind mount of a file from a devcontainer is refused by the host's Docker, so the
    gateway's config is baked into its image, and the smoke runs inside the network (a published port is on the host).
- `installer` is not in the first set: it drives a Docker daemon, which a cluster does not give a pod. A Kubernetes
  installer (a Deployment per granted server) is a separate design; until then catalog servers are hosted by their
  publisher or installed by an installer running beside a Docker host.

## Part 3. Health, shutdown, configuration

- API: `/livez` (the process answers) and `/readyz` (policy loaded, Postgres answers, the Temporal connection is up,
  migrations done). The hook port gets the same. The worker gets a small port (`HEALTH_PORT`): ready when it is polling
  its queue and has registered its agents; live while its serving loop turns.
- Shutdown: on SIGTERM stop being ready, then close the live streams (clients reconnect to another instance), then drain.
  The worker already drains for two minutes, so `terminationGracePeriodSeconds` is 150.
- As built (P2): `/livez` answers with no check; `/readyz` is 200 only when the instance is not draining, `Store.ping` (one
  query) answers and `RunController.ping` (any tenant's Temporal namespace) answers, each within 2 s, and says which failed
  (names, never addresses or error text). The hook port serves the same two paths. On SIGTERM the API fails readiness, ends the
  live streams (a new one is refused with 503), waits `DRAIN_SECONDS` (0 by default; the chart sets about 5, for the
  endpoints to be taken away), then closes its servers. The worker's `HEALTH_PORT` (none by default) serves `/livez` and
  `/readyz`: ready while it polls its queue, Temporal answers it and the control API has each of its agents registered; it
  stops being ready when it stops polling, before it drains its calls. The worker's grace period is the drain (2 minutes) plus
  a margin, of which 10 s are for a Temporal that does not answer.
- Configuration is environment and files, as now. Secrets use the `file` provider on a mounted Secret. Native adapters
  for a cloud's secret service are item 9 of "Next" and stay out.

## Part 4. The chart

`deploy/chart/agent-platform`:

- `api` Deployment (2 replicas, PodDisruptionBudget, optional HPA on CPU) with a Service for the API and one for the
  hooks; an Ingress or gateway route: `/api`, `/auth` to the API, `/` to the console, `/hooks` to the hook Service.
- `worker`: one Deployment per entry of `tenants: [{ id, tokenSecret, replicas, taskQueue }]`. A Temporal credential per
  tenant joins it, a file of its own mounted for each ([temporal-access.md](temporal-access.md)).
- `console`, an optional `box`, the `content` init container, ServiceAccounts with no rights.
- NetworkPolicy: the worker reaches the API, Temporal, the box and the hosts its tools name, nothing else; the API
  reaches Postgres, Temporal and the identity provider. This is what the k3d tier proves.
- Postgres, Temporal and the identity provider are outside the chart: managed services or their own charts.
  Their availability is not designed here.

## Part 5. Proving it

- A Compose file `deploy/compose/stack.yml` that runs the four images against the existing stand-ins: one command for
  the whole platform, and the first place the images run.
- The k3d tier becomes a CI job (manual first, then on `main`): install the chart with two API replicas, run a job, kill
  an API pod and a worker pod during a run, roll the API to a new image with an added migration. Passes when the run
  ends, a stream open on the other instance saw it, and no run was left going.
- [Unverified] that k3d works inside the CI runner with our images; the existing note says it needs care under
  docker-outside-of-docker.

## Order

| | Iteration | Why here |
| --- | --- | --- |
| P1 | Part 1.1 to 1.3 and 1.5, with the tests above | pure code, testable now, and every later step needs it |
| P2 | health, readiness, shutdown (Part 3) | small; the chart's probes need it |
| P0 | spike on bundling (Part 2) | settles the image recipe; can run beside P1 and P2 |
| P3 | images, CI build, `stack.yml` | |
| P4 | the chart and NetworkPolicy | |
| P5 | the k3d CI tier | |

Each is its own branch from `main`, merged when CI is green, as before.

## Opinionated tools evaluated [Unverified]

From the repository as it is, without trying the tools; facts about them are from memory and may be dated. Not decisions.

### Migrations

The runner in `packages/control-api/src/store/migrations.ts` already has what such tools sell: numbered migrations, a
checksum that refuses an edited one, one transaction each under an advisory lock (so instances can start together), and a
refusal to start on a newer database. The audit triggers and plpgsql functions are part of the schema.

| Tool | Opinion | Fit |
| --- | --- | --- |
| Drizzle Kit, Prisma Migrate | a schema in their DSL generates the migrations | Poor: forces an ORM in place of the Effect store; triggers and functions are not first-class |
| Atlas | declarative or versioned, lints destructive changes, `atlas.sum` | Decent, the closest to what exists; triggers and functions may be a paid tier; replaces 23 released migrations that are never edited |
| Flyway, Liquibase | mature, SQL-file first | Poor: a JVM, nothing gained |
| dbmate, goose, node-pg-migrate | plain files, a version table, a lock | Neutral: equal to the runner, so the swap costs more than it gains |
| pgroll | zero-downtime expand and contract | Later, only if rolling upgrades must never block |
| Squawk | lints migration SQL for lock-heavy or unsafe changes | Best fit: adds an opinion, replaces nothing |

Lean: keep the runner. **Done:** Squawk runs in the static CI job (`mise run migration-lint`, inside `mise run check`;
`packages/control-api/scripts/lint-migrations.mjs` takes the SQL of the migrations after the last released one, 23, out of
the TypeScript strings; `.squawk.toml`), and the runner sets `lock_timeout` (5 s) for each migration, so one that cannot
get its lock fails and rolls back instead of queueing every query behind it. **Done:** `MIGRATE=only` is the migration
job (the API's own image and file; it needs `DATABASE_URL` and nothing else, applies the migrations and ends), and an API
with `MIGRATE=off` only checks that every migration is recorded, and refuses to start otherwise; a database that is
ahead passes the check, which is the rolling-update case. The default stays `MIGRATE=on` (each start migrates), so
development and Compose are unchanged. **For the chart (Part 4):** run the job as a Helm pre-install/pre-upgrade hook and
start the API and the hook port with `MIGRATE=off`. Change a column as expand, deploy, contract. A new index on a table
that already holds rows cannot use `CONCURRENTLY` (the runner uses a transaction): mark it `-- squawk-ignore
require-concurrent-index-creation` with the reason. Moving the SQL into `.sql` files would help editors and diffs, but the checksum
covers the statement text, so it must keep the existing hashes.

### Other areas

| Area | Today | Option | Lean |
| --- | --- | --- | --- |
| Updates of digests and actions | pinned by hand (P3); most actions on moving tags | Renovate or Dependabot | Yes, first: the pins will rot; `minimumReleaseAge` in `pnpm-workspace.yaml` matches Renovate's |
| Releases and changelog | Conventional Commits, no automation | release-please | When something is published |
| Packaging (Part 4) | none | Helm, checked with kubeconform, helm-unittest and chart-testing | Helm: every managed Kubernetes takes it |
| Cluster policy | none | kube-linter or Polaris in CI, Kyverno later | Cheap; checks the non-root and read-only settings of Part 4 |
| Task runner | `just` (draft), `mise.toml`, pnpm scripts | mise tasks | Fold `just` into mise |
| Monorepo caching | `pnpm -r` | Turborepo or Nx | Not yet: CI tests take about 3m40s, mostly container start |
| Lint and format | oxlint and dprint | Biome | No: dprint with Effect style is decided |
| Supply chain | Trivy each day, signed with cosign | Syft (SBOM) | When a customer asks for one: the images say what is in them |
| Cloud infrastructure | documented only | OpenTofu or Pulumi (TypeScript) | Later, its own phase |

Order: Renovate; Squawk and the migrate-once rule; `just` into mise; Helm lint tools with Part 4.

## Decisions for Luca

1. Rate limits: accept up to N× across instances behind an ingress limit (recommended), or a shared counter?
2. Images: spike the bundle first (recommended), or go straight to checkout and `tsx`?
3. Chart only, or also `stack.yml` (recommended: both, `stack.yml` costs little and is the first proof)?
4. The installer on Kubernetes: later, as its own design (recommended), or in this chain?
5. `LISTEN` needs a direct connection to Postgres. Is a pooler in front of it in your deployment?

## Limits

No high availability for Postgres or Temporal. No cross-region. Sticky sessions are not needed (streams reconnect).
Several platforms in one namespace still need their own `TASK_QUEUE` and `SCHEDULE_SCOPE`; with a namespace per tenant
(`TEMPORAL_NAMESPACE`) they use different patterns instead. Hook limits hold exactly
only with the advisory lock; the rate limit does not.
