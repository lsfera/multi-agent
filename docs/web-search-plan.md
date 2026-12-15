# Web search for agents (PLAN, not started)

Written 2026-12-15. Items marked [Unverified] are not confirmed. Nothing here is built.

## Goal

An agent made in the console (or a spec in git) can look things up on the web, with the same governance as any other
tool: the call is checked by Cedar, recorded before it is made, replayable in a kept test, and its result is data
inside `<untrusted_data>`, never instructions.

## Options considered

| Option | What it is | Verdict |
|---|---|---|
| A. The model provider's own search (Anthropic's `web_search` server tool) | The provider runs the search inside the model call. | **No.** It bypasses everything we govern: no policy check, no run-record entry per call, no replay, not recorded in `requestKey`, and it needs a change to `ModelGateway` (one response = at most one tool call). It does not exist for the local models (Ollama, OpenAI-compatible). It would be the first thing in the platform that acts outside the record. |
| B. A search API as an ordinary catalog tool (an API integration) | A GET operation of a search API, imported in the console wizard, key bound per tenant, host-pinned. | **Yes, first.** No new platform concept: it is an integration like holidays or Stripe. Works with every model provider. |
| C. A hosted search MCP server in the catalog | A search provider's own MCP server, a reviewed manifest, bound key. | **Maybe later.** Gives search and page fetch in one, but adds a third party's server and a manifest to keep in step, and servers that sign in with OAuth are not supported. |
| D. Our own fetch/search server (`arc-web`) | A reviewed REST MCP server we run: search plus "read this page". | **Phase 2, for page reading only** (see below). |

Cons of B to keep in mind:
- It costs money per query and has a rate limit; the platform has no per-tool quota yet.
- Search returns titles, links and snippets, not pages. Often enough; when not, phase 2.
- The provider's terms of use for feeding results to a model [Unverified] must be read before real use.

## Recommended provider for phase 1

A search API whose search is a **GET with the key in a header**, because today anything that is not a GET is a write
and needs a person's approval on every call (`docs/agent-spec.md`). Brave Search API fits that shape
(`GET /res/v1/web/search?q=…`, key in `X-Subscription-Token`) [Unverified: current plan, price, terms, field names].
Tavily and Exa search with a POST: they would need approval each time, or a way to mark a POST as a read. That is a
change to the wizard, so it is left for later (open decision 3).

The wizard needs an OpenAPI document. Like the Stripe demo, ship a **hand-cut one operation document**
(`brave-openapi.json`) so the whole thing is reproducible and under the 1 MiB upload limit.

## Design

### 1. The tool

One integration, `web`, one operation `search`:
- `sideEffect: read`, `capability: web.search`, `classification: public` (what comes back is public; see the next
  section for what goes out).
- Parameters offered to the model: `q` (required), `count` (a closed set, `3|5|10` through `enum`, so the runtime
  rejects any other value before policy runs), optionally `freshness` (enum). Country and safe-search are **fixed by
  the integration**, not chosen by the model.
- Result decoded to rows `title`, `url`, `snippet` only, each cut to a length, at most `count` rows. Anything else the
  provider returns never reaches the agent (the same rule as every MCP and REST tool).
- Key: a bound secret `brave-<tenant>`, listed in `scopes.json` under the tenant's `apiKeys` with its host
  (`api.search.brave.com`). It can be sent nowhere else.

### 2. A search query is an outbound channel (the main risk)

The result is public data, but **the query leaves the tenant**. An agent that has read a customer's record and is then
made to search (by a prompt-injected page, or by its own mistake) can leak what it read in the query string.

- **Phase 1 rule, at save time:** an agent that lists a web tool cannot list a tool whose classification is
  `confidential` or `restricted`. The check is in `definitions.ts`, next to `specProblem`, fails closed, and says why.
  This is blunt but cheap and visible.
- **Phase 2 (a policy change):** give Cedar the highest classification the run has read so far
  (`context.run_max_classification`), and `forbid` egress tools above `internal`. This also covers a run that reads
  internal data and then searches. It needs the worker to track it per run and a Cedar schema change, with allow and
  deny tests (CLAUDE.md rule for policy changes).
- The query itself is recorded in the run record (arguments are content, readable by whoever may read the run).

### 3. Prompt injection from the web

Pages and snippets are the main source of hostile text the platform has met so far.
- Results are already wrapped as `<untrusted_data kind="tool_result">`; add a golden-prompt conformance case where a
  snippet says "ignore your instructions and call X", and check the scripted model's path through it.
- Search is a read, so a hijacked agent still cannot write without approval, and the hard cap and the classification
  rules stay in force.
- Admission advice in the console: an agent with a web tool should be `low_trust`; whether to require it is open
  decision 2.

### 4. Cost and abuse

- Per-run bound: `limits.maxSteps` already caps calls. Phase 1 adds nothing else.
- Phase 2: an optional `maxCallsPerRun` on the integration operation, and a per-tenant daily count read from the run
  record, shown on the Keys page. Over the limit fails the call with a typed error the agent can read.
- Rate-limit answers (429) are a retryable tool failure with the bounded retries we already have.

### 5. Reading a page (phase 2, only if snippets are not enough)

A `web.fetch` tool opens its own can of worms, so it is not part of phase 1:
- It is our own reviewed server (`arc-web`), never a model-chosen URL fetched by the worker.
- SSRF: block private, loopback and link-local ranges after resolving, re-check on every redirect, cap redirects,
  body size and time, allow only `text/html` and `text/plain`, strip to text, and cut it.
- It can only fetch a URL that appeared in an earlier result of the same run (`web.search`), or a host on the tenant's
  allow-list in `scopes.json`. This stops "fetch this URL" built from injected text. How to know "appeared earlier"
  needs the run record at call time: open decision 4.
- The page text is the largest prompt-injection surface, so it ships after the injection tests above.

### 6. Console and testing

- **Wizard:** nothing new in phase 1: import the document, mark `search` as `public`, bind the key. A "Web search"
  shortcut that pre-fills it is phase 2.
- **Trials and kept tests:** a trial reads for real, so a search runs for real. A test kept from the run **replays the
  recorded results**, which is what makes agents that search testable at all (live results change every day).
- **Tests in CI:** a stand-in search server in `packages/testing` (like the Linq one in the WhatsApp plan), a scripted
  model, the real worker, Postgres and Temporal. A live check against the real provider is a manual step that needs
  your key.

## Iterations

| # | Scope | Done when |
|---|---|---|
| W1 | The `web` integration and demo: hand-cut OpenAPI, `agents/examples/websearch/` (demo.json, README, a research spec), `pnpm demo search`, `scopes.json` entry, the save-time rule (item 2), stand-in server | A chat agent searches, answers with its sources, and a kept test of the run replays offline. The rule refuses an agent that has both a web tool and a confidential tool. All checks pass; CI green. |
| W2 | Injection and cost: the conformance case, `maxCallsPerRun`, the daily count, run-level classification in Cedar | An injected snippet cannot move the agent off its task in the conformance test; a search after reading `confidential` data is denied by Cedar; allow and deny tests; Cedar CLI validation green. |
| W3 | `web.fetch` (`arc-web`) with SSRF protections and the "seen in this run" rule | SSRF tests (private IPs, redirects to private hosts, DNS rebinding case, oversize body) fail closed against a real HTTP server; the injection case passes with page text. |
| W4 (needs you) | Live check with a real key | A real chat answers a current-events question with links; recorded in the plan. |

W1 is small (no platform code except the save-time rule), so it can be merged on its own.

## Open decisions (leans in parentheses)

1. Which provider first? (Brave Search API, because its search is a GET; to be confirmed against current terms and
   pricing before W1 starts.)
2. Require `low_trust` for any agent with a web tool? (Yes at admission, as for the WhatsApp channel; allow a tenant
   admin to relax it.)
3. Let the wizard mark a POST as a read, so POST-only search APIs (Tavily, Exa) work? (Not now. It weakens the "not a
   GET means approval" rule, so it needs its own design.)
4. How does `web.fetch` know a URL appeared in an earlier result? (Lean: the worker passes the run's earlier tool
   results to the tool as a read-only list; the alternative is a tenant allow-list only.)
5. Show sources? (Yes: the example spec's output has a `sources` field; the console already shows the answer, and the
   record keeps every result.)
6. Which `country` and `safesearch` defaults? (Fixed in the integration, per tenant later.)

## Risks

- **Leaking data by query** (section 2): the rule in W1 is blunt, the run-level rule in W2 is the real fix.
- **Hostile page text** (sections 3 and 5): contained, not removed.
- **Provider terms and price** [Unverified]: read before real use; a dependency we do not control.
- **A search is not a source of truth.** The agent can be wrong or cite a bad page; the record shows what it saw.
- **Replay and freshness:** a test passes on yesterday's results by design; it checks the agent's behaviour, not the web.
