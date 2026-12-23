# Workspaces for agents (PLAN)

Written 2026-12-20, from Luca's request that agents get a filesystem, and his idea of a virtual one that is disposable
and sharable. Not approved yet: the decisions at the end are Luca's. Items marked [Unverified] are not confirmed. Each
iteration is its own branch from `main`, merged when CI is green.

## Context
An agent holds its work in the model's context and has no place to keep anything between steps, runs or jobs. A
workspace gives it notes and plans inside a run, a place for a lead and its team to hand work over, and (later) state
between the runs of a scheduled job. Ways considered: a catalog server for files (no platform change, but its isolation
is its own, and a write may need an approval each time), a directory on the worker (lost with the pod, against the
chart's read-only root and several workers), and a virtual store behind the control API (this plan). The store is
virtual: rows, not a disk. An agent that runs code or a shell is a different feature, and the box holds no tools.

## Design
- **A workspace** has a name, a kind (its lifetime and who shares it) and files. An agent's spec lists the workspaces it
  is attached to: `workspaces: [{ name, kind, mode }]`, `mode` being `read` or `write` (default `write`).
- **Kinds:**
  - `run`: made for one run, disposed when the run ends. Notes, plans, large tool results kept out of the context.
  - `task`: the lead's workspace, attached to the members it delegates to (the write ledger is scoped the same way:
    the lead's run). Disposed with the lead's run. A member lists it `mode: "read"` or `"write"`.
  - `job`: kept across the runs of one job; the only kind that needs caps and a delete rule. **Not in the first
    iterations**: it waits for Luca's decisions on caps.
- **Tools:** four ordinary tools, `file_read`, `file_write`, `file_list`, `file_delete`, named in an agent's `tools` like
  any other, each taking `workspace` (a fixed set of values: the names the agent is attached to, as `read_skill` takes
  a skill id) and `path`. The platform offers them as one more kind of source beside API integrations, data sources,
  catalog servers, skills and peers (`apps/worker/src/sources.ts`), so an agent gets them only by listing them, the
  policy sees their descriptors, and the workflow does not change. `file_write` and `file_delete` are write tools
  (`sideEffect: "write"`, `idempotent`: the same content at the same path again is the same file), so they are keyed,
  recorded before they happen, escalate and wait for an approval where policy asks, and in a trial stop at the first
  write (`would_write`). A tool on a workspace attached `read` refuses a write before any store call.
- **Store:** `agent_files (tenant, workspace, path, content, bytes, sha256, written_by_run, written_at)` in Postgres,
  and a `workspaces (tenant, id, kind, owner_run, created_at, disposed_at)` table that says which run owns one and
  whether it is gone. A `FileStore` port with a memory and a Postgres adapter and one contract test, as the others.
  Current content only: the history of a file is the run record, which already holds each write's arguments, content
  included (whoever sees a run sees it). A disposed workspace loses its files, not that record.
- **Which workspace a call means:** the worker resolves `(kind, name)` to an id from the run it is serving: a `run`
  workspace's id derives from the run id, a `task` one from the lead's run id (a team member's run knows its lead).
  A model never sees or names an id. The tools are built per agent, so nothing outside its list is reachable.
- **Reach:** the worker calls `/internal/files/{read,write,list,delete}` on the control API with its tenant's ingest
  token (a new client in `packages/control-client`, beside the ledger and limits). What a credential reads or writes is
  its tenant's, and the API checks that the run belongs to that tenant and is still going, so a finished run cannot write.
- **Disposal:** a sweep (`sweep:workspaces`, one instance at a time as the other sweeps) disposes the workspaces of runs
  that ended, were killed, or were lost, and `disposed_at` is set in the same transaction as the delete of its files. A
  `task` workspace goes when its lead's run ends. A disposed workspace answers reads with a typed error.
- **Paths and content:** relative, `[A-Za-z0-9._/-]`, at most 200 characters and 5 levels, no `..`, no empty parts.
  Text only (UTF-8), at most 256 KB a file and 200 files a workspace [Unverified: defaults, see decisions]. A write over
  a cap is refused with a typed error the model reads; nothing is silently cut.
- **Sharing writes:** last write wins. `file_write` takes an optional `if_match` (the sha256 it read), refused with a
  typed error when the file has changed, so two members can avoid overwriting each other.
- **Trust:** a read's content comes back inside `<untrusted_data>` like every tool result: a file written from
  untrusted input is a way to plant instructions, so it is never put in the system prompt.
- **People:** Cedar `workspaces/read` on a new `Workspace` resource, tenant checked, allowed to whoever may read the
  owning run [Unverified: the default, a decision]. Console: the run page lists its workspaces and files (view,
  download); a disposed one shows that it is gone and what was written, from the record.
- **Later backends:** the port allows an S3-API adapter (large or binary files, the kept kind) with the same contract
  test; Redis or Valkey would give `run` workspaces expiry without a sweeper but adds a component and weaker durability.
  Neither is in this plan.
- **Migration:** the next free number (24 went to agent packs), linted by Squawk: two new tables, so no existing rows are
  locked.

## Iterations
**W1. Run workspaces: store, API and tools.** The migration, `FileStore` (memory, Postgres, contract test), the service
and the internal routes, the control-client, the four descriptors, the spec field with its checks (`specProblem`: unknown
kind, a name twice, a file tool with no workspace, a workspace with no file tool), the worker's source, the disposal
sweep, docs/agent-spec.md. Only the `run` kind.
Test first, on real Postgres and Temporal: (a) a write through one tenant's token is not readable through another's;
(b) two runs of one agent have separate `run` workspaces; (c) a scripted-model run writes a file and reads it back in
a later step; (d) when the run ends the sweep disposes the workspace and its files are gone, and a run that was killed
or lost is disposed too; (e) a write over a cap is refused and nothing is stored; (f) a retried `file_write` leaves
one file; (g) a trial stops at the write; (h) a path with `..` is refused before any store call; (i) a finished run
cannot write; (j) a `read` attachment refuses a write.
Files: `packages/control-api/src/{store/*,service/files.ts,edge/app.ts}`, `packages/control-client/src`,
`packages/arc-llm/src/spec.ts`, `apps/worker/src/{sources,program}.ts`, the layering table in
`packages/testing/test/architecture.test.ts` only if a dependency changes (none expected).

**W2. Task workspaces.** A lead's workspace attached to its members: the id derived from the lead's run, the member's
`mode`, `if_match`, and a test that a team passes a draft from one member to another (a replay fixture only if the
workflow's commands change, which they should not).

**W3. Policy and console.** `Workspace` resource and `workspaces/read` in `policy/` (allow and deny tests), a live
topic, the run page's files, download. Console e2e.

**W4. The kept kind, if wanted.** `job` workspaces with caps and a delete rule, after Luca's decisions.

**W5. Use and docs.** One example: a lead whose members share a draft through a task workspace, and the demo.

## Not in this plan
Object storage and binary files; a file's own versions; quotas per tenant; deleting by age; real directories for code.

## Decisions for Luca
1. **Kinds to build first:** `run` and `task` (this plan), the `job` kind later or never.
2. **Caps:** 256 KB a file and 200 files a workspace as defaults; and whether a tenant total is wanted (only the kept
   kind needs one).
3. **Who reads:** whoever may read the owning run (this plan), or admins only.
4. **Disposal and the record:** a disposed file stays readable in the run record, because the record holds each write's
   content (this plan, by the rule that whoever sees a run sees it). Say if files must leave no trace: it would conflict
   with that rule.
5. **Delete by a person:** only the agent deletes (this plan, files go with the run), or the console can too.
