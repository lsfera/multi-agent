# Files for agents (PLAN)

Written 2026-12-20, from Luca's request that agents get a filesystem; option 3 of three was chosen (a per-tenant store
behind the control API). Not approved yet: the decisions at the end are Luca's. Items marked [Unverified] are not
confirmed. Each iteration is its own branch from `main`, merged when CI is green.

## Context
An agent holds its work in the model's context and has no place to keep anything between steps, runs or jobs. A file
store gives it notes and plans inside a run, state between the runs of a scheduled job, and drafts or reports a person
reads. The three ways considered: a catalog server for files (no platform change, but its isolation is its own and a
write may need an approval each time), a scratch directory on the worker (lost with the pod, against the chart's
read-only root and several workers), and a store behind the control API (this plan).

## Design
- **Tools:** four ordinary tools, `file_read`, `file_write`, `file_list`, `file_delete`, named in an agent's `tools` like
  any other. They are offered by the platform as one more kind of source, beside API integrations, data sources, catalog
  servers, skills and peers (`apps/worker/src/sources.ts`), so an agent gets them only by listing them, the policy sees
  their descriptors, and the workflow does not change. `file_write` and `file_delete` are write tools (`sideEffect:
  "write"`, `idempotent`: the same path and content again is the same file), so they are keyed, recorded before they
  happen, escalate and wait for an approval where policy asks, and in a trial stop at the first write (`would_write`).
- **Where:** a table `agent_files (tenant, space, path, content, bytes, sha256, written_by_run, written_at)`; the
  `FileStore` port has a memory and a Postgres adapter and one contract test, as the others. Current content only: the
  history of a file is the run record, which already holds each write's arguments (content included, by the rule that
  whoever sees a run sees it).
- **Reach:** the worker calls `/internal/files/{read,write,list,delete}` on the control API with its tenant's ingest
  token (a new client in `packages/control-client`, which already carries the ledger and limits). What a credential
  reads or writes is its tenant's. The space is fixed by the tools built for each agent, so a model cannot name another.
- **Space:** v1 is one space per agent id, in the tenant. A job's runs share it (state between runs); two agents do not
  (a lead's team hands work over in the task, as now).
- **Paths and content:** relative, `[A-Za-z0-9._/-]`, at most 200 characters and 5 levels, no `..`, no empty parts.
  Text only (UTF-8), at most 256 KB a file and 200 files a space [Unverified: defaults, see decisions]. A write over a
  cap is refused with a typed error the model reads; nothing is silently cut.
- **Trust:** a read's content comes back inside `<untrusted_data>` like every tool result: a file an earlier run wrote
  from untrusted input is a way to plant instructions, so it is never put in the system prompt.
- **People:** Cedar `files/read` and `files/delete` on a new `Space` resource (tenant checked; who may read a run's
  files = who may read the agent's runs [Unverified: the default, a decision]). Console: a Files page per agent: list,
  view, download, delete with a confirm.
- **Migration:** the first one after the Squawk lint (version 24): a new table, so no existing rows are locked.

## Iterations
**F1. Store, API and tools.** Migration 24, `FileStore` (memory, Postgres, contract test), the service and the internal
routes, the control-client, the four descriptors and the worker's source (offer, version, `specProblem` accepting the
names as reserved to this source), docs/agent-spec.md.
Test first, on real Postgres and Temporal: (a) a write through one tenant's token is not readable through another's; (b)
two agents of one tenant have separate spaces; (c) a scripted-model run writes a file, a second run of the same job
reads it; (d) a write over a cap is refused and nothing is stored; (e) a retried `file_write` leaves one file; (f) a
trial stops at the write; (g) a path with `..` is refused before any store call.
Files: `packages/control-api/src/{store/*,service/files.ts,edge/app.ts}`, `packages/control-client/src`,
`packages/arc-llm/src/spec.ts`, `apps/worker/src/{sources,program}.ts`, the layering table in
`packages/testing/test/architecture.test.ts` only if a dependency changes (none expected).

**F2. Policy and console.** `Space` resource and actions in `policy/` (allow and deny tests), a live-update topic, the
Files page, a link from the run page to the files a run wrote. Console e2e.

**F3. Use and docs.** One example agent that keeps state between runs (a holidays job that remembers what it reported),
docs, and the demo.

## Not in this plan
Object storage and binary files; shared spaces between agents (a named space listed per tenant, as skills are; a later
step if wanted); a file's own versions; quotas per tenant; deleting files by age. The last two are decisions for Luca,
as retention of runs is.

## Decisions for Luca
1. **Space:** one per agent (this plan), or per job, or named spaces shared by listed agents.
2. **Caps:** 256 KB a file, 200 files a space as defaults; and whether a tenant total is wanted.
3. **Who reads:** whoever may read the agent's runs (this plan), or admins only.
4. **Delete by a person:** allowed in the console (this plan), or only the agent deletes.
5. **Age:** no deletion by age (this plan, as the record).
