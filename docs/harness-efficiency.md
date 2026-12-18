# Agent harness efficiency: research and assessment (2026-12-18)

Status: research and assessment, no code. Items marked [Unverified] are not decisions.
Sources: the code as it is on `main`, and the public material listed at the end. Nothing here was run against a live
key (the project rule: a model is always scripted or recorded in tests), so **every saving below is a published or
illustrative number, not a measurement of this platform**. Step H0 exists to fix that first.

This extends `docs/caching-assessment.md` (PR #41, provider prompt caching and its token accounting), which is not
repeated here. Read the two together: caching decides what a repeated token costs, and this document is about how many
tokens there are to repeat.

## Summary

The goal is fewer tokens per **completed task**, not per request. A cheaper step that makes the run need more steps is
not a saving.

| # | Lever | Evidence | Fit here | Verdict |
| --- | --- | --- | --- | --- |
| H0 | Measure tokens per step | done on the examples' test runs: see "H0 result" below | `pnpm --filter @agent-platform/arc-llm token-profile` | **Done; needs real runs to finish** |
| H1 | Provider prompt caching, cache-aware budget | caching assessment, A and B | small, already designed | **Do** (separate PR) |
| H2 | Mask old tool results; the agent's own notes stay | JetBrains: masking about halves cost, solve rate equal or better than summarizing | good fit, but **with the cache on it pays only for long runs with large results** (H0 result) | **Not yet; first H1, then only if real runs are long** |
| H3 | Smaller results at the source (fields, concise form, paging) | Anthropic's tool-writing guidance | per connector, in `arc-db`, `arc-mcp`, integrations | **Do, per connector, driven by H0** |
| H4 | Compact result encoding (tables instead of repeated keys) | mixed: big on uniform arrays, loses on nested data | one function (`dataJson`) | **Measure, then maybe** |
| H5 | Several independent reads in one step | fewer round trips; each round trip re-sends the history | the largest structural change, touches the workflow | **Design, not now** |
| H6 | Load tool schemas on demand (tool search) | large cut for big tool sets; little for small ones | our specs list few tools; caching makes schemas cheap | **No, until a spec has many tools** |
| H7 | Summarizing compaction by a model | not better than H2 in the one controlled study | an extra model call and a loss of fidelity | **No**; only for long conversations, later |
| H8 | Effort and model per agent, found by a sweep | Anthropic's cost guidance: the last lever, not the first | we have kept tests that run with a live model | **Later, per agent, with its tests** |
| H9 | Programmatic tool calling, batch API | large for code-run tool use; batch is 50% for work nobody waits on | clashes with a policy check per call and with step-by-step approval | **No** |

Order: H0 → H1 → H3 → H8, with H2, H4 and H5 only if real runs show the need. (H0 changed the order: H2 came before H3 in the first draft.)

## Where the tokens go today

`buildRequest` (`packages/arc-llm/src/prompt.ts`) renders one request per step, from scratch:

- **`tools`**: every tool of the spec, plus the skill reader, delegate, `ask_user` and finish. Each carries a `note`
  parameter. Sent on every step.
- **`system`**: about 450 tokens of fixed rules, the start date, and sections for team, conversation and skills. The text
  of each skill the agent has read is added here too (it moves the system after each `read_skill`; see A3 in the
  caching assessment).
- **`user`**: one string with the task input, then **every earlier step**: the call, the note, and the full result
  inside `<untrusted_data>`. A result is cut at 6,000 characters (`MAX_RESULT_CHARS`, about 1,500 tokens) and JSON-encoded
  with its keys repeated.
- **Output**: one tool call per step (`disable_parallel_tool_use: true`, `anthropic.ts`), `max_tokens` 2,048 by default,
  and a `note` of up to 500 characters on every call.

Consequences, in the order they matter:

1. **Input is quadratic in the number of steps.** Step *k* re-sends the results of steps 1 to *k-1*. A run of 10 steps
   with 1,500-token results sends about 70,000 result tokens in total, though only 15,000 were ever produced.
2. **Results are the long part.** The research below puts observations at roughly 84% of an agent turn in a coding
   agent; our tool results (database rows, API pages) may be similar [Not confirmed: the runs H0 could read are too short, see H0 result].
3. **Old results are rarely read again.** The model wrote a `note` with each call, and the prompt tells it that the note
   is "your only memory of your reasoning on later steps". The harness already asks the model to do the summarizing
   that other systems pay a second model call for.
4. **One call per step multiplies 1 and 2.** An agent that needs three independent reads takes three steps, each
   re-sending the history.
5. **What already helps**: no timestamp in the prompt (the date is the run's start day), results capped,
   deterministic rendering, tool results marked as data, token limit per run (`maxTotalTokens`) shared out to a team.

## What the research says

- **Context is a budget, and quality falls as it fills.** Anthropic's engineering post frames the goal as the smallest
  set of high-signal tokens, and names three tools: clearing old tool results, summarizing (compaction), and memory
  outside the window. Clearing "drops old, re-fetchable results while keeping the record that the call happened".
  Clearing invalidates a cached prefix, so it should clear enough to be worth that.
- **Masking beats summarizing on cost, and is as good on success.** JetBrains Research (arXiv 2508.21433) compared both
  inside SWE-agent on SWE-bench Verified with five model setups. Simply hiding old observations about halved the cost
  against a raw agent and matched or slightly beat the solve rate of LLM summarization; a hybrid cut a further 7 to 11%.
  Caveat from the authors: one scaffold and one benchmark, so initial evidence for others.
- **The cache is the first thing to protect.** The Manus team calls the cache hit rate the most important number of a
  production agent: keep the prefix stable, append only, serialize deterministically (unstable JSON key order silently
  breaks it), and do not add or remove tools mid-task but mask which are allowed. Their price example is a tenfold
  difference between cached and uncached input. Context that is dropped should stay restorable (they keep a path or URL).
- **Tool design is a token lever.** Anthropic's guidance for tools: return what the agent needs, offer a concise and a
  detailed form, and paginate, filter or truncate with sensible defaults, with truncation messages that point to how to
  get the rest. A secondary summary quotes about 206 against 72 tokens for detailed against concise on one example
  [Unverified, not read in the original].
- **Tool search and programmatic calling cut a large tool set and long tool chains.** Anthropic reports about 85% fewer
  tokens for tool definitions with on-demand search, and 24 to 37% fewer for programmatic tool calling on complex
  tasks. The figures come from secondary summaries here [Unverified]; both help most with large catalogs and many
  chained calls.
- **Compact encodings are workload dependent.** An independent May 2026 benchmark (arXiv 2605.29676) found compact
  formats cut schema and result tokens by up to 23% in tool loops, with accuracy effects that depended on the model.
  The format's own docs say flat uniform tables gain most and deeply nested data gains nothing or loses to compact JSON.
- **Prompt compression is the wrong tool for agent state.** LLMLingua-style compression works on prose; the studies
  found do not test tool outputs, accuracy falls as compression rises, and it needs a separate model.
- **More tokens can mean better answers.** Anthropic reports that token use alone explained about 80% of the
  difference in performance on its research eval, and that multi-agent runs cost around 15 times a chat. So the goal is
  to stop paying for tokens that carry nothing, never to cap a run that needs them.

## H0 result (2026-12-18)

The tool is `pnpm --filter @agent-platform/arc-llm token-profile <requests.jsonl>`: it reads each request a run made, splits it
into system, tool schemas, task, and each step's call, note and result, and projects a longer run of the same shape.
Set `TOKEN_PROFILE_FILE=<absolute path>` while running any test that uses `scriptedGateway` to collect requests. Tokens are
characters / 3.5, an estimate; it does not need a key.

**There are no real runs to profile.** The run record of the devcontainer's databases is empty (`run_events` has no
rows in `platform` or `platform_demo`; the 129 runs in `platform` are sample data), the repository holds no recorded
model calls, and the recorded Temporal histories are two to four steps made by a scripted brain. So the data below is
68 requests from the test suites of the triage, refund, box and arc-llm packages: 35 runs, of which 10 had three steps
or more and none more than four, with a scripted model and made-up tool results.

**What it shows.**

- **System prompt and tool schemas are 91% of what these runs send** (4,244 characters, about 1,200 tokens, at the median;
  80 to 97% by run). Results are 4%, notes 1%. In the 25 runs of one or two steps the figure is 90%.
- Sent against made: a 4-step run sends 3.8 times what it made, a 3-step run 2.7 to 2.9 times.
- The results in these runs are small (median 118 characters). Real ones are not: a database page or an API object is
  hundreds to thousands, up to the 6,000-character cap. That is the number to get from real runs.

**Projection** of a longer run built from these pieces (the table is the tool's own output; cache reads 0.1, writes 1.25;
hiding keeps the last 3 results; each cell is a share of today's cost, 100):

| result size | steps | sent today | hide old results | cache | cache + hide |
| --- | ---: | ---: | ---: | ---: | ---: |
| 500 characters | 5 | 8.0k | 100 | 39 | 39 |
| 500 characters | 10 | 20.3k | 93 | 27 | 32 |
| 500 characters | 20 | 57.9k | 79 | 20 | 23 |
| 4,000 characters | 5 | 18.0k | 100 | 48 | 48 |
| 4,000 characters | 10 | 65.3k | 75 | 31 | 38 |
| 4,000 characters | 20 | 247.9k | 47 | 21 | 22 |
| 4,000 characters | 40 | 965.2k | 28 | 16 | 12 |

**What it changes in this document.**

1. **Caching (H1) is the first and by far the largest lever** at every length and result size: about half the cost at 5
   steps, a fifth at 20. This was already the caching assessment's conclusion; now it has numbers of the right shape.
2. **Hiding old results (H2) does not pay once the cache is on**, except for long runs with large results (the 4,000
   character rows at 20 steps or more). A block of hidden results rewrites the whole prefix at the write price. Without a
   cache (a provider that has none, or a prefix that cannot be kept stable) hiding is worth 20 to 70% at 20 steps. The
   quality argument for hiding (a smaller window, less to read past) is not in this table, and I have no measurement of it.
3. **The fixed part matters more than I had assumed**: 1,200 tokens of system and tools at each step. After caching it
   costs a tenth; before, trimming the tool schemas (a `note` property on every tool, descriptions) pays at every step.
   That is a cheap lever to look at: measure a spec's schema size against its descriptors.
4. **The one-call-per-step rule (H5) is the other multiplier** and its size is the same table read the other way: each
   step avoided removes one request, the cost of the history so far.

**What is still open.** The only way to settle H2, H3, H4 and H5 is runs with real results, a real model and real step
counts. The tool is ready for them: a run's recorded requests (`TOKEN_PROFILE_FILE`, or `modelCall` events of the run
record) go straight in. Until then the order above stands on the projection, and the projection is only as good as its
assumptions (the cache lifetime holds between steps; results of the sizes shown).

## H0. Measure first (the plan that this section carried out)

Why: every number above is from somewhere else, and the order of H2 to H5 depends on where our tokens are.

What: a script (or test helper) that reads recorded runs and reports, per spec and per step: input tokens, split into
system, tools, task, history by result and by note; output tokens; the share of the run's input that is a result older
than *n* steps; the rate of `invalid` answers; the number of steps per completed run. The record already holds each
request and its usage (`modelCall` in `brain.ts`), and `requestKey` fixtures hold the same for tests. Token counts use
the provider's counting endpoint, not character estimates (`count_tokens` needs a key, so run it once, by hand, on
recorded text, and keep the result as a fixture).

Done when: for each shipped example (refund, triage, staff, support, supply, travel, holidays) there is a table, and
the cost of one typical run is known to within a factor of two.

Cons: recorded fixtures are small runs; real runs are longer and so more skewed toward history. The counts are an
underestimate of the problem, which is the safe direction.

## H1. Caching (already assessed)

Do it as the caching assessment says, with the cache-inclusive budget (its B). H2 and H5 below are designed to keep its
prefix valid. Without H1, H2 is the biggest saving; with it, H2 is smaller but still real, because a cached token still
costs a tenth, not nothing, and still fills the window.

## H2. Mask old tool results; keep the notes

**Idea.** From step *n+1* on, the history shows each old result as a stub and keeps its call and its note:

```
3. orders.search {"status":"open"}
<untrusted_data kind="note" step="3">Found 14 open orders; C-1 has the refund.</untrusted_data>
<untrusted_data kind="tool_result" step="3">omitted: 5,812 characters, a read. Call it again if you need it.</untrusted_data>
```

**Why it fits.** The prompt already makes the note the agent's memory. The study's best simple method is exactly this
plus a good summary, and our summary is free: the model wrote it with the call, in the same output.

**Rules that keep it safe** (each is a test):

- Only **reads** are masked. A write's result and any error stay: they carry what was done and what failed.
- The latest *n* results stay (start with *n* = 3 [Unverified, tune on the kept tests]).
- A result shorter than a threshold stays whole (a stub is not smaller than 300 characters).
- The record is untouched: the run record, spans and the console still show the full result (`docs/run-record.md`). Only
  what the model sees changes, so authorization and audit are as before.
- It is a pure function of the history, so a recording still replays and the request stays deterministic.

**Interaction with the cache.** Masking changes bytes that were already sent, so it invalidates the cache from the
masked item on. Masking one more result at every step would do that at every step. Mask in **blocks** instead: at steps
*n*, *2n*, *3n*, everything older than the last *n* results turns to stubs. Between the block steps the prefix is
append-only and caches as in H1; at a block step one write of the shorter prefix pays for the cheaper steps that follow.
Anthropic's clearing guidance says the same: clear enough at once to be worth the loss.

**Cons.**

- A masked id or amount that is needed later forces a second call: a read, so it costs tokens, a Cedar check and a
  record entry. The system prompt says "use ids and amounts exactly as they appear", so a model may re-read; if H0
  shows this, keep fields the agent named in its notes, or let a spec mark result fields as always kept.
- The shape of the prompt changes, so it is a **box contract change** (the golden cases pin the prompt) and every
  recorded fixture needs re-recording. Not a workflow change, so no `patched()`.
- It does not help runs of two or three steps. A spec can switch it off.
- Untested here: whether our agents' notes are good enough. The refund and staff kept tests can say (tests kept from
  runs run with a live model, results from the recording).

## H3. Smaller results at the source

The 6,000-character cap is a blunt last resort: it cuts the end of whatever came, and the model cannot ask for the rest.

- **`arc-db`**: a data source's query already names columns; add a per-source default row limit and a `truncated: true,
  total: N` marker, and let the agent page.
- **API integrations (the console wizard)**: let the admin choose the fields of a response to keep, so a 40-field
  object reaches the model as the five that matter.
- **`arc-mcp`**: a catalog server's results are the publisher's; wrap them with the same cap and marker, and flag
  servers whose results are routinely cut (from H0).
- **A cut says how to get the rest.** Today it is `…[truncated N chars]`. Name the lever ("narrow the query or ask
  for a page").

Cons: a projection that hides a needed field makes an agent wrong in a way that is hard to see. Keep the projection an
admin's reviewed choice, versioned with the integration (`definition_versions`), and never default it.

## H4. Compact encoding of results (measure, then maybe)

`dataJson` is `JSON.stringify`. An array of 50 uniform rows repeats every key 50 times. A table form
(`columns: [...]`, `rows: [[...]]`) removes that. Gains depend on the data: large for result sets, nothing for the small
nested objects most of our API tools return. The independent benchmark found accuracy moved with the model.

Do it only if H0 shows large uniform arrays are a real share, and then in `dataJson` for arrays of flat objects only,
leaving everything else as it is. Cons: another prompt change (box contract), another re-recording, and a format the
model has seen less of. Compare on the kept tests before and after.

## H5. Several independent reads in one step

Today a model may make one call per step, by design: policy, approval and record are per call, and a write's idempotency
key is `${runId}:${step}:${tool}`. An agent that needs the customer, the orders and the ticket makes three steps and
re-sends the history three times.

Allow a step to carry **several reads** (never a write or an approval-gated call), run together, results returned
together, as the lead's `delegate` already does for members. Each read still goes through the policy check and is
recorded before it is made.

Cons, and why it is not now:

- It changes the sequence of workflow commands: behind `patched()`, a new recorded history and a replay fixture (CLAUDE.md, Temporal rules).
 .
- The step number, the note and the run record assume one call per step.
- Models make worse parallel choices than sequential ones when one read depends on another.
- Written down only as the design to come back to if H0 shows many runs spend most steps on independent reads.

## H6. Tool search: not yet

Loading tool definitions on demand pays when a tool set is large (a catalog server with dozens of tools). Our specs
list their tools, usually a handful, and after H1 the schemas are cached at a tenth. The extra step it needs costs a
round trip, and adding tools mid-run breaks the cache (the Manus point). Revisit when a granted catalog server brings a
spec past about 20 tools [Unverified threshold], and then offer the server's tools through one `search` tool of ours
rather than the provider's, so it works with every gateway and under Cedar.

## H7. Summarizing compaction: not now

It costs a model call, it loses detail, and the one controlled study found it no better than masking while sometimes
making runs longer. Our notes already summarize. The exception is a long **conversation** (`conversation: true`), whose
history grows with every person's turn and is not a tool-result pile: later, masking of old results plus a summary of
old turns, designed with the console's chat pages in view.

## H8. Effort and model per agent (last)

`model.effort` and the model are per agent in the spec. Moving an agent to a lower effort, or a cheaper model for its
read-only steps, trades quality for cost, so it comes after the free wins and with an eval. We have the eval: tests
kept from runs (`tests/run`, a trial with `replay`) re-run an agent with a live model against recorded tools. A sweep per
agent (effort `low`, `medium`, `high`) against its kept tests, once H1 and H2 are in, gives the number. Nothing to build
except a script and a rule that a spec change that lowers effort needs its kept tests green. Also measure the rate of
`invalid` answers (a step with no tool call or a bad result wastes a whole request).

## H9. What not to adopt

- **Programmatic tool calling** (the model writes code that calls tools in a sandbox): it saves tokens on long chains,
  but our rule is a policy check and a record entry **before each call**, with approval where Cedar says so. Code that
  calls tools in a loop hides the calls from that check unless every call is routed back through it, which is a
  re-implementation of the workflow inside a sandbox. Also needs the provider's code tool, so it breaks gateway
  portability and the shared-nothing design.
- **Batch API**: half price for work nobody waits on, but a run is a chain of dependent steps, each waiting for its
  tool, and a delay of hours on each step makes a run take days. A single-step job (classification) could use it; none
  of the examples is one.
- **Prompt compression models**: a separate model, lossy, and written for prose.
- **Dropping the `note`** to save output tokens: it is the memory that makes H2 work. If anything, shorten it
  (`MAX_NOTE_CHARS`, 500) after H0 shows how long real notes are.

## Plan

| Step | Change | Needs |
| --- | --- | --- |
| 1 | H0: token profile (done on test runs; redo on real runs) | `token-profile`, `TOKEN_PROFILE_FILE` |
| 2 | H1: caching and cache-inclusive budget | the caching assessment, PR #41 |
| 3 | H2: block masking, behind a spec flag, off by default | only if real runs are long with large results; box contract change; kept tests; re-recording |
| 4 | H3: result limits, markers and field choice per connector | per package; reviewed projection |
| 5 | H8: effort sweep per agent | kept tests; after 2 to 4 |
| later | H4, H5, H6, H7 | only if H0 shows the need |

Each step is measured against H0's table on the same recorded runs, and kept only if tokens per completed task fall and
the kept tests stay green.

## Open questions for Luca

1. Is a masked result acceptable in the model's view when the person reading the run record still sees all of it? (My
   answer: yes, the record is what is audited; the model's view is an input, as the prompt text is.)
2. H5 changes the one-call-per-step rule. Is that rule a product decision (easier to review a run step by step) or a
   convenience? The answer decides whether H5 is ever worth writing.
3. Can you give me one real run to profile? (There is none in the repository or the devcontainer's databases: see H0 result.)

## Sources

- Anthropic, [Effective context engineering for AI agents](https://anthropic.com/engineering/effective-context-engineering-for-ai-agents)
  and [Context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing)
- Manus, [Context engineering for AI agents: lessons from building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
- Lindenbauer et al., JetBrains Research, [The Complexity Trap](https://arxiv.org/abs/2508.21433)
- Anthropic, [Writing effective tools for agents](https://anthropic.com/engineering/writing-tools-for-agents) (read through
  secondary summaries)
- Anthropic, [Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use) and
  [Manage tool context](https://platform.claude.com/docs/en/agents-and-tools/tool-use/manage-tool-context) (figures
  through secondary summaries)
- Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Kutschka and Geiger, [compact formats in tool-calling loops](https://arxiv.org/abs/2605.29676) (as summarized by search;
  one figure in it looked garbled in extraction, so read the paper before quoting it)
- [An empirical study on prompt compression](https://arxiv.org/abs/2505.00019) and
  [ACON, compressing agent histories](https://arxiv.org/abs/2510.00615)
