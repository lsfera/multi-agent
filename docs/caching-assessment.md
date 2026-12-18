# Caching in front of agent interactions: assessment (2026-12-18)

Status: assessment, no code. Items marked [Unverified] are not decisions.
Sources: the code as it is on `main`, and Anthropic's prompt caching reference as bundled with the `claude-api` skill
(the numbers below are from there; third-party blog posts disagreed with each other and are not used).
Nothing here was run against a live key (the project rule: a model is always scripted or recorded in tests).

## Summary

| Layer | Worth doing? | Why |
| --- | --- | --- |
| **A. Provider prompt caching** (cache markers on the model request) | **Yes, first.** | Every step of a run re-sends the whole task and every earlier tool result. That is quadratic in the number of steps. The request is already almost prefix-stable. About 1 iteration. No storage of ours. |
| **B. Token accounting that survives A** | **Yes, with A (a must).** | `input_tokens` from the provider excludes cached tokens, so the run's token budget would silently under-count. |
| C. Tool-result cache | Not now. | Little repeat within a run, real staleness and authorization risk across runs. Design below if a measured need appears. |
| D. Model-response cache (ours) | No. | Requests are unique per run. The one real repeat (a retried activity) is rare and A already makes it cheap. |
| E. Cache of the control API's reads | No. | No measured load. Live updates already tell the console when to re-read. |

Storage, as asked: **A needs none** (the provider holds it). If C is ever built, an **in-process bounded LRU per
instance**. Postgres and Redis are not worth it for this (reasons in C).

## How a model step is built today

`buildRequest` (`packages/arc-llm/src/prompt.ts`) renders one request per step, from scratch and as pure data:

- `tools`: the spec's tools in spec order, then the skill reader, the delegate tool, `ask_user`, and the finish tool.
- `system`: fixed instructions + the run's start date + team/conversation/skills sections.
- `user`: **one string**: the task input, then `Steps so far:` with every earlier call, its arguments and its result,
  then a last line `Step N of at most M. Call the next tool.`

The Anthropic adapter (`arc-llm/src/anthropic.ts`) sends `messages: [{ role: "user", content: req.user }]` and no
`cache_control` anywhere. There are no assistant turns: each step is a new conversation that carries the history as text.

So step *k* pays for the system, the tools, the task and all *k-1* earlier results again, at full price.

## A. Provider prompt caching

**What the provider does.** Caching is a prefix match over `tools` → `system` → `messages`: any changed byte invalidates
everything after it. A breakpoint (`cache_control: { type: "ephemeral" }`, 5-minute lifetime, optionally `ttl: "1h"`)
makes the prefix up to it readable by the next request. A hit refreshes the lifetime. At most 4 breakpoints. A write
costs 1.25× the input price (2× for the 1-hour lifetime) and a read costs 0.1× (0.05× on Opus 5.5 and Sonnet 5.5). A prefix shorter than the model's minimum silently does not cache (512 tokens on
the 5.5 models [Unverified, the docs say to check]; 1024 to 4096 on older ones). Caches are per workspace.

**Why this request is a good fit.** It is already built in the right order and deterministically: stable parts first,
the volatile line last, history append-only. One thing to prove first: the text of step *k* must be a byte-for-byte prefix of step *k+1*'s. `dataJson` is `JSON.stringify` without sorting keys, so that holds only if a stored result comes back with its keys in the same order on every step (it does if history travels as Temporal payload JSON, and would not if a result were re-read through a Postgres `jsonb` column) [Unverified]: A1 starts with a test that renders two consecutive steps of a recorded run and compares them. Three things stop it working today:

1. **No markers.** Nothing is cached at all.
2. **One string.** A breakpoint must sit at the end of a block. With the whole `user` as one string, the only place is
   after `Step N of at most M`, a line that changes every step, so every request would write and none would read (a
   pure surcharge). The string has to be two blocks: the stable part (task and steps so far) and the one-line tail.
3. **A system prompt that moves mid-run.** `SKILLS(skills, history)` adds the text of every skill the agent has read, so
   the system changes after each `read_skill`, and that invalidates everything after it. Smaller problem: it is only the
   agents with skills.

**Change, in order of value** (each is small):

- *A1. Split the request's user text into a stable part and a tail*, and have the Anthropic adapter send two blocks with
  one breakpoint at the end of the first, plus one on the last system block (shared by every run of the same agent, so
  concurrent runs of a frequent job read each other's system and tools). Keep it out of the recording key: add an optional
  field to `ModelRequest` that `requestKey` leaves out, or recorded fixtures all change. [Unverified: check that the box
  (`arc-llm/src/box.ts`, contract `box.v1`) carries the field and that its golden cases are unchanged; a prompt change is a
  contract change there, a cache hint is not meant to be.]
- *A2. Record the cache fields.* Add `cacheReadTokens` and `cacheWriteTokens` as optional, additive fields next to
  `inputTokens` in `ModelResponseSchema` (contracts) so the run record, the span (`gen_ai.usage.*`) and the console show
  them. Optional means no version bump and old recordings still decode.
- *A3. Skills out of the system prompt* (agents with skills only): put a loaded skill's text where it does not move the
  prefix. The safe operator channel for that is a `role: "system"` message in `messages`, which the 5.5 models and Opus 5.5
  accept and Sonnet 5 does not. Because our history is one rendered string, it would be a third block rather than a
  message. Skills are followed as operator instructions (CLAUDE.md), so moving them into plain user text weakens that:
  do not do it silently. Decide separately; A1 and A2 do not need it.
- *A4. Pin thinking and effort per agent.* They are part of the cached prefix; a change between steps rewrites it. The
  spec already fixes both per agent, so this holds as long as nothing varies them per step. Do not add that.

**Where it will not help.**

- A run that waits for an approval for longer than 5 minutes restarts cold: one write of the whole prefix, as today's
  cost plus the write premium. The 1-hour lifetime pays only for gaps of 5 to 60 minutes and doubles the write price, so
  leave it at 5 minutes until the record shows such gaps. Do not add keep-alive requests.
- Agents whose system, tools and task are under the minimum. Silent, no harm, no gain.
- Concurrent steps with one prefix (the lead's team members start together): the first write must begin streaming before
  the others can read it, so a burst pays full price. Order matters only if it shows in the usage numbers.
- Providers other than Anthropic. `openai-compat.ts` uses the other provider's own automatic prefix caching (no markers,
  minimum length, [Unverified] details). The same prefix-stable request helps there, and only the usage field to record
  differs. Not part of A1.

**Illustration, assumed numbers, not measured.** A 10-step run on Sonnet 5.5 ($2.00 per million input tokens, $0.10 per
million read), 3,000 tokens of system, tools and task, and 1,000 tokens added per step:

- Uncached: 3,000, 4,000, … 12,000 = 75,000 input tokens = $0.150.
- Cached (breakpoint at the end of the stable part): 12,000 written at $2.50 per million, 63,000 read, about 1,000
  tail tokens full price: $0.030 + $0.006 + $0.002 = **$0.038, about 75% less**. It grows with the number of steps and
  the size of tool results, which are the long part of real runs. Measure on recorded runs before quoting it to anyone.

## B. The token budget must count what was cached (do with A)

`workflow.ts` adds `usage.inputTokens + usage.outputTokens` to `tokensUsed` and enforces the run's token limit
(`maxTotalTokens`, also the share a lead hands its team members) against it. The provider reports `input_tokens` as **the uncached remainder only**. After A, a run that really reads 400,000
tokens would show a few thousand, and its limit would never trip. That is a limit weakening silently, which the project
rules forbid. So the Anthropic adapter must report `inputTokens` as `input_tokens + cache_creation_input_tokens +
cache_read_input_tokens` (the whole prompt) and carry the two cache counts separately (A2). Add a test with a scripted
response that has cache fields, and one that checks the budget trips on the sum. Because `inputTokens` keeps its meaning
(prompt size), nothing downstream (console totals, `trip-check`) changes.

Cost then needs the split to be computed, and it is already carried. Where someone prices a run, a read is 0.1× and a
write 1.25×; a flat per-token price would overstate.

**A check that does not rot.** The failure to fear is a later change to prompt assembly that silently stops caching.
Add an integration test with a recorded two-step run asserting the second request's `cacheReadTokens` is positive, and
show cache reads in the run record. Recorded fixtures keep this offline.

## C. Tool-result cache (not now)

Reads (MCP servers, database sources, API integrations) could be cached for a short time, keyed by tool and arguments.

- **Little to gain inside a run.** An agent rarely repeats an identical read in one run, and the platform already tells
  the model its earlier results (the history).
- **Across runs it is a correctness and authorization question, not just staleness.**
  - Database sources log in per job (`docs/database.md`): a result read under one identity must never be served to
    another, so the key would need the tenant, the job and the identity, which shrinks reuse to almost nothing.
  - Every call is authorized by Cedar and recorded before it is made (`docs/run-record.md`). A hit would still have to
    pass Cedar and be recorded, so it saves only the call, not the checks.
  - A trial or a test replays tool answers from a recording and refuses live calls (`core.callTool`); a cache would be a
    second source of truth next to that.
  - Writes are never cacheable, and "is this tool read-only" must come from the descriptor (policy attributes live on
    catalog descriptors, never in specs).
- **If a measured need appears** (one slow, expensive read called by many runs): an optional `cacheTtlSeconds` on the
  catalog descriptor (absent = never), a per-instance bounded LRU keyed `(tenant, job, identity, tool, canonical
  arguments)`, no write-through, and a console-visible `cached` mark on the record. Per instance and in process, because a
  shared store (Postgres, Redis) would add load or a service for entries that are cheap to rebuild and unsafe to share;
  it matches the other in-process choices here (the change hub, the wake).

## D. Model-response cache (not worth it)

`requestKey` already hashes a request, so a cache is easy. Hits are not: each request holds the run's own task input and
growing history, so two runs almost never produce one. The one real repeat is Temporal retrying an activity whose model
call succeeded, which is rare and, after A, cheap (the retry reads the prefix from the provider's cache). A hit would also
have to be recorded as a call and skip the model's side of "a live model in trials", which tests rely on.

## E. A read cache for the control API (not worth it)

No measurement shows database load from reads, and Cedar must authorize each caller, so a shared cache of responses is
awkward. If load appears: first check the lists' queries and the paging (done), then conditional requests (ETag) before
any cache. Live updates (`GET /api/events`) already make the console re-read only when something changed.

## Proposed order

1. **A1 + A2 + B** in one iteration, behind the existing Anthropic adapter only, test first with scripted gateway
   responses that carry cache fields: markers on the right blocks, `requestKey` unchanged (existing fixtures replay
   untouched), the budget counts the sum, the record shows reads.
2. **Measure** on a few real runs (cache reads per step, the cold start after an approval). Decide A3 and the lifetime
   from numbers.
3. C only for a named read with a measured cost. D and E: leave.

## Open questions for Luca

- Is `maxTotalTokens` set on any real job today? B changes what `inputTokens` means to match the whole prompt, which
  is the safe reading, but it raises counts for anyone who set limits from numbers seen before caching (none exist yet,
  since nothing is cached).
- Do skills' operator authority matter enough to keep A3 as a separate decision (recommended), or may loaded skills move
  into the user turn?
