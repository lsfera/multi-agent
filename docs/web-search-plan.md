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
| E. An egress gateway (nginx) in front of every provider (Luca, 2026-12-15) | A reverse proxy only workers can reach: it holds the provider keys, applies each tenant's limits and parameter bounds, caches and logs. The integration's address is the gateway. | **Yes, as the way B and the self-hosted option are reached** (steps W0 and W1). It is where limits and key custody live, not where decisions are made: those stay in Cedar. See "The gateway". |
| D. Our own fetch/search server (`arc-web`) | A reviewed REST MCP server we run: search plus "read this page". | **Phase 2, for page reading only** (see below). |

Cons of B to keep in mind:
- It costs money per query and has a rate limit; the platform has no per-tool quota yet, which is why the gateway
  (option E) enforces one per tenant from the first step.
- Search returns titles, links and snippets, not pages. Often enough; when not, phase 2.
- The provider's terms of use for feeding results to a model [Unverified] must be read before real use.

## Search providers

Prices below come from vendors' pages and from third-party comparison articles that **disagree with each other**;
every number is [Unverified] until read on the vendor's own page on the day we start W1. Sources are listed at the end.

What the platform needs from a provider: a search that is a **GET** (today anything that is not a GET is a write and
needs a person's approval on every call, `docs/agent-spec.md`), a key we can bind to one host, and JSON we can cut down
with `keep` (the integration keeps named fields; it cannot rename them, so the agent sees each provider's own field
names).

| Provider | Search call | Rough price [Unverified] | Fits phase 1? | Notes and cons |
|---|---|---|---|---|
| **Brave Search API** | GET, key in the `X-Subscription-Token` header | $5 per 1,000 requests, with $5 of credit each month, card required; sources disagree on whether a free plan still exists | **Yes** | Its own index (not a reseller). Terms for feeding results to a model are priced and worded separately [Unverified]: read them first. |
| **SearXNG, self-hosted (DIY)** | GET `/search?q=…&format=json`, no key | Infrastructure only | **Yes** | See the next section. |
| Kagi Search API | Not checked | $12 per 1,000 on Kagi's page (third parties quote other numbers); prepaid credits | Unknown | High quality, but a small ecosystem and a paid account. |
| Tavily | POST, bearer key | About $8 per 1,000 pay-as-you-go (third-party) | Only with open decision 3 | Built for agents (cleaned snippets). A POST means approval on every call today. |
| Exa | POST, key | $4 to $12 per 1,000 depending on endpoint (third-party) | Only with open decision 3 | Meaning-based search, good for research; same POST problem. |
| Perplexity Search API | Not checked | $5 per 1,000, a cheaper "fast" mode at $1 (third-party) | Unknown | Vendor lock to a product that also sells answers; check the call shape first. |
| Serper | Not checked | About $1 per 1,000 on the smallest pack (third-party, paid price hard to verify) | Unknown | Returns Google results through a third party: its terms, and Google's, are a risk to look at before use. |
| Mojeek | Not checked | Price on request | Unknown | Independent index, bespoke terms. |
| Google Programmable Search (Custom Search JSON API) | GET | n/a | **No** | Closed to new customers and **ends 2027-01-01**; new engines can only search listed sites. |
| Bing Search API | n/a | n/a | **No** | Reported retired in August 2025, with Azure's "Grounding with Bing" as the replacement [Unverified: secondary sources]; not a plain API. |

**Choosing:** use **Brave** as the managed provider in W1 (GET, own index, simple key) and **SearXNG** as the DIY one
(W1b). The tool the agent sees is the same either way, so a tenant can pick by cost, privacy or terms.

### The DIY option: SearXNG, self-hosted

SearXNG is an open-source meta-search engine: it forwards a query to many upstream engines and merges the answers. It
fits our integration without platform code.

- **Call:** `GET /search?q=…&format=json`. The JSON format is off unless `json` is added to `search.formats` in
  `settings.yml`, otherwise the answer is 403. We ship that setting.
- **No key.** The integration is declared without a subscription key, so protection comes from the network instead of
  a bound secret: the instance sits on an internal address that is **not public**, and the REST server must be told it
  may call it (`REST_INTERNAL_HOSTS`; an address that is not public https is refused otherwise; redirects are never
  followed).
- **Limiter:** SearXNG's bot limiter throttles API-style requests per client address (one guide reports a default of
  4 per hour [Unverified]) and needs Valkey or Redis to work. For a private instance with one trusted client, turn the
  limiter off or allow-list the worker's address; never on a public instance.
- **Where it runs:** one more service in `deploy/compose` for local use, and a small deployment later. Nothing
  else to build for W1b: an integration document, a `keep` list and a demo.
- **Pros:** no vendor account, no per-query price, no per-tenant key to bind, and the provider cannot see which
  tenant asked; works offline from any paid service; the only option we fully control.
- **Cons, plainly:**
  - It **scrapes upstream engines**. Their terms of use and the legal position of doing so for a business are not
    ours to settle: this needs a decision before production use.
  - Upstream engines block or slow an address that sends many queries: results can be empty, captcha pages, or
    different from day to day. Quality varies with the engines enabled.
  - Queries still reach those engines, from our address. The privacy gain is "not tied to a tenant account", not "never
    leaves the building".
  - We run and update it. There is no SLA.
  - The field names differ from Brave's (`content` rather than `description`, the exact names are [Unverified]).
    The agent copes, but a kept test recorded with one provider does not carry over to the other.
- **Not an option: our own index.** Crawling the web ourselves is far outside what this platform is for.

The gateway (design section 0) is what puts both behind one address and lets a tenant swap providers without touching
agents. Normalising their field names is a separate, later choice (open decision 7).

## Design

### 0. The gateway (nginx) in front of the providers

An nginx container on the platform's internal network, reachable by workers only (never public), is the one address
search traffic goes to. The integration's base URL is the gateway; the provider is behind it.

```mermaid
flowchart LR
  worker["Worker (tenant acme)"] -- "Authorization: tenant key" --> gw["nginx gateway"]
  gw -- "provider key, bounded query" --> brave["Brave Search API"]
  gw -- "no key, internal" --> searx["SearXNG (private)"]
  gw -. "log: tenant, query, status" .-> log["access log / OTLP"]
```

**What it does, per tenant** (the tenant is found from the key the worker sends, a bound secret `search-<tenant>`
listed in `scopes.json` `apiKeys` with the gateway's host, so the existing "this key goes to this host only" rule
applies unchanged):
- **Key custody.** It swaps the tenant's key for the provider's. The provider key never reaches a worker, a run or
  a trial.
- **Provider by tenant.** The same path (`/search`) goes to Brave for one tenant and SearXNG for another, from a
  per-tenant map. A tenant changes provider without any agent changing.
- **Parameter bounds.** It forces country and safe-search, clamps `count`, drops unknown parameters and refuses a
  query over a length (for example 200 characters). The length cap also limits how much a hijacked agent can leak per call.
- **Quota and rate.** `limit_req` and `limit_conn` per tenant, and a per-tenant request quota. Tenants cannot use
  each other's allowance, and SearXNG's own limiter can stay off because the gateway protects it.
- **Cache.** A short cache (minutes) keyed on the normalised query: fewer paid calls, and a provider outage or a
  burst is absorbed.
- **Log.** One line per call: tenant, query, status, cache hit. It goes to the same collector as the rest.
- **Network choke point.** In the cluster, workers get no route to the internet except to the gateway (a
  NetworkPolicy; the k3d tier is the place to test it). That makes "an agent can reach the web only through this
  door" true at the network level, not only in code.
- **Fail closed.** Unknown key: 403. Provider down or too slow: 502 or 504 with no fallback to another provider.

**Policy as data.** A tenant's policy is a small block in `config/scopes.json` (provider, quota per day, rate,
maximum `count`, maximum query length, allowed `freshness` values), read through the `ConfigSource` port like the
rest. A generator renders it into nginx `map` and `include` files, and the gateway reloads on change. Provider keys
come from the `SecretStore` when the config is rendered, so they stay in one place. Changing a tenant's limits is a
config change, not an nginx edit.

**What it does not do.** It cannot see the run: not the agent's data classification, not approvals, not whether the
run has read confidential data. Those decisions stay in Cedar (section 2). The gateway limits volume and shape; it does
not decide who may search. Two places deciding the same thing would drift, so the gateway enforces and Cedar decides.
It is also not for page reading (section 5): a general fetch through nginx is exactly the open proxy we do not want.

**Compared with writing it ourselves (`arc-web`):**
- nginx wins on proxying, caching, rate limiting, TLS and operations that people already know, with no code to keep up.
- Our own TypeScript server wins on reading tenant policy live from `ConfigSource` (no reload), on typed tests in the
  repo's own style, and on normalising provider fields (nginx cannot rename JSON fields without njs or Lua).
- Plain nginx has no live reconfiguration, so a reload is needed on each policy change: fine for a few tenants,
  awkward for hundreds.
- The compose file already carries a TODO for `agentgateway` with a Cedar decision call. If that is the platform's
  chosen gateway, this might belong there instead [Unverified: not looked at]. Open decision 9.

**Cons to accept:** the provider keys now also live in the gateway's rendered config (a second place a secret is
written, even if generated); a reload loses nothing but must be tested; and the gateway adds a hop and one more
thing to run, and one more outage cause (the plan makes it fail closed, so search stops, never goes around).

### 1. The tool

One integration, `web`, one operation `search`:
- `sideEffect: read`, `capability: web.search`, `classification: public` (what comes back is public; see the next
  section for what goes out).
- Parameters offered to the model: `q` (required), `count` (a closed set, `3|5|10` through `enum`, so the runtime
  rejects any other value before policy runs), optionally `freshness` (enum). Country and safe-search are **fixed by
  the integration**, not chosen by the model.
- Result decoded to rows `title`, `url`, `snippet` only, each cut to a length, at most `count` rows. Anything else the
  provider returns never reaches the agent (the same rule as every MCP and REST tool).
- Key: a bound secret `search-<tenant>`, listed in `scopes.json` under the tenant's `apiKeys` with the **gateway's**
  host. It can be sent nowhere else, and it is not a provider key: the gateway swaps it. The gateway's address is on
  the REST server's internal list (`REST_INTERNAL_HOSTS`), which is how plain http inside the network is allowed.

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

- Per tenant: the gateway's rate and daily quota (section 0) from the first step, so a runaway agent cannot spend
  another tenant's allowance or the whole account.
- Per run: `limits.maxSteps` already caps calls. Phase 2 adds an optional `maxCallsPerRun` on the integration
  operation. A per-tenant count read from the run record, shown on the Keys page, is only for display: the gateway is
  what enforces. An over-limit call fails with a typed error the agent can read.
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
| W0 | The gateway alone: nginx in `deploy/compose` (pinned by digest), the renderer from the tenants' `web` block, per-tenant key swap, bounds, rate and quota, cache, log line; real nginx in a container in the tests (`packages/testing`), a stand-in upstream | Against a real nginx and the stand-in: tenant A's key reaches the upstream with the provider key and tenant B's does not share A's quota; an over-long query, an unknown parameter, an unknown key and a dead upstream are all refused (none reaches the upstream); a cache hit does not reach the upstream; the log line carries tenant and query. |
| W1 | The `web` integration through the gateway and demo: hand-cut OpenAPI, `agents/examples/websearch/` (demo.json, README, a research spec), `pnpm demo search`, `scopes.json` entry, the save-time rule (item 2), stand-in server | A chat agent searches, answers with its sources, and a kept test of the run replays offline. The rule refuses an agent that has both a web tool and a confidential tool. All checks pass; CI green. |
| W1b | The DIY provider: SearXNG in `deploy/compose` behind the gateway with JSON on and its own limiter off, a second tenant policy, `pnpm demo search` working with no paid key | The same research spec answers through SearXNG with no key set; a test shows SearXNG itself is not reachable except through the gateway (and that a public address is refused by `REST_INTERNAL_HOSTS`); a note in the plan on what the live results looked like. |
| W2 | Injection and cost: the conformance case, `maxCallsPerRun`, the daily count display, run-level classification in Cedar | An injected snippet cannot move the agent off its task in the conformance test; a search after reading `confidential` data is denied by Cedar; allow and deny tests; Cedar CLI validation green. |
| W3 | `web.fetch` (`arc-web`) with SSRF protections and the "seen in this run" rule | SSRF tests (private IPs, redirects to private hosts, DNS rebinding case, oversize body) fail closed against a real HTTP server; the injection case passes with page text. |
| W4 (needs you) | Live check with a real key | A real chat answers a current-events question with links; recorded in the plan. |

W0, W1 and W1b are small (platform code is only the save-time rule and the config renderer), so each can be merged on its own.

## Open decisions (leans in parentheses)

1. Which provider first? (Brave for the managed one, SearXNG as the DIY one; both are GETs. Brave's price and terms
   are confirmed on its own page before W1 starts.)
2. Require `low_trust` for any agent with a web tool? (Yes at admission, as for the WhatsApp channel; allow a tenant
   admin to relax it.)
3. Let the wizard mark a POST as a read, so POST-only search APIs (Tavily, Exa) work? (Not now. It weakens the "not a
   GET means approval" rule, so it needs its own design.)
4. How does `web.fetch` know a URL appeared in an earlier result? (Lean: the worker passes the run's earlier tool
   results to the tool as a read-only list; the alternative is a tenant allow-list only.)
5. Show sources? (Yes: the example spec's output has a `sources` field; the console already shows the answer, and the
   record keeps every result.)
6. Which `country` and `safesearch` defaults? (Fixed in the integration, per tenant later.)
7. Normalise provider fields into one `{title, url, snippet}` shape? (Not in W0 to W1b: agents cope with each
   provider's names. If wanted later, do it in the gateway with njs (nginx's JavaScript module, in the official
   image [Unverified]) or in `arc-web`; kept tests are tied to one provider's field names until then.)
8. Is SearXNG acceptable for production, given it scrapes upstream engines? (Local and development use only until
   you have decided on the terms question; production tenants use a paid provider.)
9. nginx, our own `arc-web`, or `agentgateway` (already a TODO in the compose file) for the gateway? (nginx for W0:
   proxying, cache and rate limits are what it is good at; revisit if per-tenant policy must change live, or if
   `agentgateway` is confirmed as the platform's gateway.)
10. Where do a tenant's search limits live? (A `web` block per tenant in `config/scopes.json`, rendered to nginx;
    shown, and later editable, in the console's tenant settings.)

## Risks

- **Leaking data by query** (section 2): the rule in W1 is blunt, the run-level rule in W2 is the real fix. The
  gateway's length cap and quota only limit how fast something can leak.
- **Two places holding a provider key** (the secret store and the gateway's rendered config): generated, never
  committed, never logged; the render step is tested for that.
- **The gateway becomes a single point of failure for search.** It fails closed on purpose.
- **Policy drift:** limits in nginx and decisions in Cedar must not overlap; the gateway only limits.
- **Hostile page text** (sections 3 and 5): contained, not removed.
- **Provider terms and price** [Unverified]: read before real use; a dependency we do not control. Google's own search
  API and Bing's are gone for new users, so the choice is narrower than it was.
- **SearXNG upstream blocking and terms:** results can be empty or blocked at any time, and the legal position of
  scraping is open decision 8.
- **A search is not a source of truth.** The agent can be wrong or cite a bad page; the record shows what it saw.
- **Replay and freshness:** a test passes on yesterday's results by design; it checks the agent's behaviour, not the web.

## Sources (read 2026-12-15)

- [Brave Search API pricing](https://api-dashboard.search.brave.com/documentation/pricing) and [Brave's launch post](https://brave.com/blog/most-powerful-search-api-for-ai/)
- [Firecrawl: Brave Search API alternatives](https://www.firecrawl.dev/blog/brave-search-api-alternatives) (reports no free plan is listed)
- [SearXNG search API](https://docs.searxng.org/dev/search_api.html), [limiter](https://docs.searxng.org/admin/searx.limiter.html) and [bot detection](https://docs.searxng.org/src/searx.botdetection.html)
- [Kagi API pricing](https://kagi.com/api/pricing) and [Mojeek's API page](https://www.mojeek.com/services/api.html)
- [Tavily vs Exa vs Perplexity](https://resources.rework.com/tools/ai-data-infra/tavily-vs-exa-vs-perplexity-api) and [a price-per-1,000 comparison](https://dupple.com/learn/best-search-apis-for-ai-agents) (third-party, figures disagree)
- [Google's Custom Search JSON API overview](https://developers.google.com/custom-search/v1/overview) and [Brave on the 2027 shutdown](https://brave.com/learn/google-api-shutdown/)
