# Agents talking to each other over A2A (PLAN)

## Status
| Iteration | State |
|---|---|
| A0 spike | Done: `@a2a-js/sdk` 1.3.0 speaks spec 1.0 and its JSON-RPC handler needs no Express. The SDK is used. |
| A1 inbound | Built ([jobs.md](jobs.md#called-by-another-agent-a2a)). Client tokens are named in `scopes.json` (`a2aClients`), not in `service-tokens.ts`. The A2A test kit was run on 2026-12-29 ([below](#measured-against-the-protocol)). |
| A2 outbound | Built ([jobs.md](jobs.md#asking-a-peer)). Two platforms tested end to end on real Temporal and Postgres. |
| A3 console | Built: peers in the agent form and on the admission page, a job's callers in the job form, tasks asked of peers on the run page. |
| A4 supply scenario | Built: `pnpm demo supply` ([guide](../agents/examples/supply/README.md)). The demo's files are tested on two platforms. |
| Peers added in the console | Decided by Luca 2027-01-01. The API and the worker are built ([jobs.md](jobs.md#asking-a-peer)). |

Written 2026-12-17 and approved by Luca. Items marked [unverified] are not confirmed. Each iteration is its own branch
from `main`, merged when CI is green.

## Context
Agents need to communicate, e.g. order → inventory → replenishment. Today only a lead hands tasks to a team inside one
deployment, one level deep. A2A (spec v1.0) adds the chain and reaches other platforms. Done means: **two platforms of
ours**, the chain working end to end. Decided by Luca: inbound callers are **service identities**; what can be called is
an **admitted job**; a write is approved **on the platform that performs it**.

## Design
```
platform A                                    platform B
order ──A2A──> inventory ────────A2A───────> replenishment ──> purchase order (approval here)
```
A **peer** is always reached over A2A, on the same platform or another. `team` (local child runs) is unchanged.

**Calling**
- Peer entry reviewed in git, `peer-catalog/<id>/peer.json` (card address, skill, secret name, description,
  classification, capability, timeout; all required but the secret). Tenants get it in `config/scopes.json`; the secret
  is limited to the peer's host by `apiKeys`. https, loopback or an allowed internal host.
- Or added by a tenant admin in the console (decided by Luca 2027-01-01): any public address, as for an API integration,
  with a secret only where `apiKeys` permits it. Nobody reviewed the address, so its card and every call reach nothing
  inside the network but the worker's `REST_INTERNAL_HOSTS`, and follow no redirect.
- Spec gets `peers: [id]`; the `delegate` tool lists members and peers (5 in total).
- Workflow: send → poll with a growing timer (cap 5 min) → result as untrusted data; kill cancels. A change to its
  steps goes behind `patched()`, as runs that ask a peer may be under way. `messageId` = `<run>.<step>.<n>`, so a
  repeat returns the same task.
- Fail closed: timeout or unreadable outcome ends the caller `escalated`; a trial stops at a peer call; an agent with
  peers may hold no `restricted` tool.

**Being called**
- A job gets an `a2a` block beside `push` (allowed clients, input, rate and concurrency limits, all required), so a
  manager admits **who may call**. No approval waivers. Conversation jobs are not exposed.
- Served on the hook port, reusing `hooks.ts`. Bearer token per client and tenant (no dev default with OIDC); Cedar
  `a2a/call` with allow and deny tests; a client reads only its own tasks.
- Agent card, `SendMessage`, `GetTask`, `CancelTask`; no streaming or push.
- Task = run: running or waiting → `WORKING`; succeeded → `COMPLETED`; cancelled → `CANCELED`; denied or rejected →
  `REJECTED`; else `FAILED`, with our own status in metadata so `escalated` survives.

**Bounds:** `hops` in metadata, refused above 3 and added to Cedar's `run_depth` (stops loops); the caller sends a token
share, the peer takes the smaller of it and its own.

## Iterations
**A0.** Spike `@a2a-js/sdk` 1.3.0: spec 1.0, and serving from Hono without Express [both unverified]; else hand-write
the operations. New `packages/arc-a2a`, the only importer (lint rule).
**A1. Inbound.** `control-api/src/{edge/hooks,domain/jobs,domain/scopes,edge/server,edge/service-tokens}.ts`, `policy/`, `docs/jobs.md`. Done when a
standard client runs an admitted job, sees the approval pause and gets the result.
**A2. Outbound.** Peer catalog, `peers`, workflow branch, versions.
`arc-llm`, `arc-runtime/src/{workflow,core,activities,schemas}.ts`, `contracts`, `control-api`, `apps/worker`.
Reuse the `delegate` branch, `authorizeDelegation`, `releaseOf`.
**A3. Console.** Peer calls on the run page, peers in the agent form and admission, a job's clients.
**A4. Supply scenario.** `agents/examples/supply` (made-up orders/stock/purchasing API, three agents, using skills if
Plan 1 is done); `pnpm demo supply` starts two API + worker pairs with separate databases and task queues.

## Verification
- Real Temporal and Postgres, scripted model; test first for A1 and A2. The chain succeeds; A waits while B's purchase
  order awaits approval; rejection reaches the order agent; a repeated send makes one run; kill on A cancels on B; B down
  past the timeout escalates; wrong client, other tenant, unadmitted job and hop 4 are refused; over-cap order denied.
- `pnpm -r typecheck`, `pnpm -r test`, `pnpm lint`, `pnpm format:check`, `mise run check`; the A2A test kit on A1
  ([below](#measured-against-the-protocol)). By hand: `pnpm demo supply`, approve on platform B.

## Measured against the protocol
On 2026-12-29, with the project's test kit ([a2a-tck](https://github.com/a2aproject/a2a-tck), commit `5e6f37c`, for
specification 1.0.1, JSON-RPC only), questions of our own where the kit asks none, and our client against a server made
with the protocol's SDK. The API was the real one, with its store in memory and no Temporal. The kit sends no token, so a
proxy added it, and reported the end of runs in place of a worker. In the last run it did so while the server held the
call; a message whose task nothing would have ended was sent with `returnImmediately`, as the kit waits 30 s at most.

| Kit's tests | Passed | Failed | Skipped |
|---|---|---|---|
| Before | 51 | 17 | 195 |
| After the first fixes | 53 | 14 | 195, and 1 failed as optional |
| With `ListTasks`, the wait and a card that can be cached | 61 | 6 | 195, and 1 failed as optional |

Mended: the error codes for push notifications, an unknown or ended task and a file; a patch number in the version, and
the version in the address; a caller's `contextId`, which was replaced without a word and is now refused; and, in our
client, a peer that answers only when the task has ended (its answer was lost after 20 s) or that answers in text (the
text was dropped).

Then: `ListTasks`, a `SendMessage` that waits, a card that can be cached ([jobs.md](jobs.md), "Called by another agent
(A2A)") and, in our client, a peer that answers with a message or with data that is no object, or that asks for input.

Of the 6 left, five come from the job that was tried, which gives none of the answers the kit scripts.
`CORE-MULTI-002a` is the kit's own: the rule wants a `contextId` that is not taken refused, and the test takes a refusal
for a failure. Still open:

| Gap | What it means |
|---|---|
| `SendMessage` waits 50 s at most, then gives the task as `working`, and not at all for a caller that sends `metadata.hops`; the kit does not notice | the protocol says it must wait for the end, or for a question |
| A peer that asks for a sign-in | read as working until the peer's time is up, unless it goes on by itself |

The server waits, but not past 50 s, as a connection that says nothing for 60 s is cut: less than the protocol's must for
a longer task. A platform that sends `metadata.hops` is answered at once, so platforms older and newer than the wait can
be updated in any order. Left out by choice, as the protocol allows: streaming, push notifications, gRPC and HTTP+JSON,
an extended card, signed cards.

## Limits
The caller pins the peer entry, not the other side's release; a peer added in the console is reviewed by nobody before
the manager's admission of a job that asks it; polling can deliver a result up to 5 minutes late; no trace across
platforms; a third-party agent may ignore hops and budgets.
