# Spec-driven LLM agents (DRAFT)

Direction (Luca): a workflow is built by configuring dependencies (tools, connectors, policies, budgets) and giving the
LLM agent a spec. No per-use-case code beyond connectors. Items marked [Unverified] or "lean" are not decisions.

## The shape

```mermaid
flowchart LR
  subgraph spec["Spec (JSON data)"]
    S["goal and instructions<br/>tool names<br/>output fields<br/>limits, model"]
  end
  subgraph catalog["Catalog (connectors)"]
    C["tool descriptor + impl"]
  end
  S --> compile(["compileSpec"])
  C --> compile
  compile --> D["AgentDeclaration + impls"]
  subgraph platform["Platform (unchanged)"]
    W["agentRun workflow (generic)<br/>Cedar, approvals, idempotency,<br/>audit, kill, step budget"]
  end
  D --> W
  W --> B["Brain = LlmBrain"]
  B --> G["ModelGateway port"]
  G --> A["Anthropic | record | replay"]
```

- **Spec** (`packages/arc-llm/src/spec.ts`, decoded with Effect Schema): id, instructions, risk tier (`standard` or
  `low_trust`, no other word), tool names, output fields, limits (`maxSteps`, `approvalTimeoutMs`, optional
  `maxTotalTokens`, `maxRepairs` and `inputTimeoutMs`), model (`id`, `maxTokens`, `effort`), optional `conversation`.
  `maxSteps` is 40 at most (25 for an agent made in the console): each step is given what the ones before it read, and a
  run too large for Temporal would hang, not fail.
  Example: `agents/examples/triage/src/triage.spec.json`.
- **Catalog**: the connectors. A catalog entry is a tool descriptor plus an implementation. The descriptor holds every
  policy-relevant attribute (side effect, classification, capability, idempotency, amount field). A spec only names
  tools, so it cannot make a write tool look like a read, grant itself a capability, or drop the approval.
- **`compileSpec`** resolves a spec against the catalog into the existing `AgentDeclaration` plus implementations, with
  typed `InvalidSpec` failures (unknown tool, reserved name, bad output field).
- **`LlmBrain`** implements the existing `Brain` port. One model call per step, as an activity. The workflow loop, tool
  gate, Cedar check, approvals, idempotency keys, audit and kill switch are the ones the refund agent already uses.
- **`ModelGateway`** port: provider-neutral request (system, user, tools, max tokens, effort) and response (at most one
  tool call, stop reason, usage). Adapters: Anthropic (`@agent-platform/arc-llm/anthropic`), recorder, replayer, scripted.

A catalog entry can also come from an MCP server: see [mcp.md](mcp.md).

## Running a spec without code

`apps/worker` serves its tenant's agents, from three places:

| Where | Who has it |
|---|---|
| `tenants/<tenant>/agents/*.spec.json` (`TENANTS_DIR`) | that tenant only |
| `agents/specs/*.spec.json` (`AGENTS_DIR`) | every tenant that has the tools it names |
| the console, under **Agents** | the tenant it was made in |

An agent file with an id that another file of the tenant or a common one has stops the worker at startup. The two folders
are read through the configuration port. In development `tenants/` is read unless `AGENTS_DIR` is set without
`TENANTS_DIR`: a worker told where its agents are serves those only.

The agents' tools come from three sources, each with an id, a version and its tools:

- the API integrations saved in the console (`<integration>.<operation>`);
- the data sources of `db-catalog/` its tenant has in `scopes.json` (`databases`), with a login per job
  ([database.md](database.md));
- the catalog servers granted to its tenant, installed or hosted ([mcp.md](mcp.md)).

An agent can also come with its API, skills and jobs as one **agent pack**, which a tenant admin installs, upgrades and
removes as one thing ([packs/README.md](../packs/README.md)). Its agents are then served like those made in the console.

A tool is served when exactly one source offers it; one that two sources offer is not offered in the console either.
Ids are unique across the three: an integration cannot take the id of a data source or catalog server (one saved before
a source with its id came to git is not used), and a data source and a catalog server sharing an id stop the API and
the worker at startup. Both folders must be there: a missing or bad one stops the worker at startup, as a bad spec
file does.

```sh
pnpm --filter @agent-platform/worker start
```

A new scenario is then a source, an agent and a job, as files (in
`tenants/<tenant>/agents` and `/jobs`) or all in the console ([jobs.md](jobs.md)): no TypeScript.

- A tool is named as its source offers it: `<integration>.<operation>` as the wizard shows it, a query's name in
  `source.json`, a tool's name in a catalog manifest. The console's agent form says where each comes from.
- Settings: `DB_CATALOG_DIR` and `CATALOG_DIR` (default `db-catalog/` and `mcp-catalog/`, read at startup; they must be
  what the control API reads), `DB_ALLOW_PLAINTEXT=on` for a local database without TLS, and the secrets behind the
  names bound in the console (`SECRET_<NAME>` by default).
- The spec picks its model: `"model": { "provider": "ollama" | "anthropic" | "openai", "id": "..." }`.
- The worker serves one tenant (`TENANT`). An agent with a tool nothing offers is left out, with a warning that says
  where it would come from. With no agent to serve, the worker still takes its tenant's work, so that a run whose agent
  is gone ends and can be stopped; it says it is not ready. A catalog server is connected at its first call,
  so one that is down fails its calls, not the other agents. A source that cannot be served at all (a hosted server
  with no key bound) leaves out only the agents that need it; it is tried again every 30 s, and serving starts again
  only once it can be served. Of each source the worker serves only the tools its agents name.
- It takes on 100 model and tool calls at once, or as many as `WORKER_STEPS` says. A tenant may have several workers
  ([jobs.md](jobs.md#several-workers-of-one-tenant)).
- It looks for changes to spec files, console agents, integrations, the tenant's data sources and its grants every 5 s,
  and starts its Temporal worker again when what it serves changes. Calls under way are finished first (up to 2 minutes,
  also when the process is stopped); new work waits until then. With none under way it waits 10 s at most for a Temporal that
  does not answer. A model call lost with its worker, or on its way to one that was stopping, is made again by another after
  30 s, and so is one whose worker cannot reach Temporal for that long. A run whose agent or a source it reads changed then
  stops, a minute later, unless another worker still has what it began with ([jobs.md](jobs.md#versions)).
- A spec file that cannot be read or is not a valid spec is reported once, and the worker keeps serving the last set of
  files that was good until it is fixed.
- Model keys per job (`LLM_KEY_SCOPES`) and recorded model runs are not served by this worker; the example workers still
  cover those.

## Talking with a person

An agent with `"conversation": true` is offered one more tool, `ask_user`: it says something to the person who started
the run and waits for the answer. Each exchange is a step like a tool call, so the next prompt is built from them as
from any other result, with what the person said in `<user_message>` tags.
The prompt tells the agent to say its answer with `ask_user` and wait, and to call `finish_run` only when the person
says they need nothing more, so a spec made in the console needs no instruction about it: tick *It talks with a person* and
the first answer is followed by the person's next question. (Checked with `qwen3.8:27b-mlx`: three of three answers were
said, not finished with. [Unverified] for other models.) Who may answer, what is recorded and the
limits are in [run-record.md](run-record.md#chat). `tenants/acme/agents/travel-assistant.spec.json` is one.

## The date

A model is told the day its run started (UTC), so it can work out periods and deadlines. It is the run's start, not the
current time, so a long conversation keeps the day it began. Model recordings leave the date out of their key.

## Skills

An agent with `"skills": ["<id>"]` (at most 10) may read know-how written once for several agents.

- A skill is `<id>/SKILL.md`, in one of two folders: front matter with `name` (the folder's name) and `description`,
  then the text, 16 KB at most. Only that file is used: agents run no code. A bad one stops the API and the worker at
  startup. Both read the folders once, so a change needs a restart.
- A tenant has every skill of its own folder, `tenants/<tenant>/skills` (`TENANTS_DIR`), and those of the common folder,
  `skills` (`SKILLS_DIR`), that `scopes.json` lists for it (`skills`). Its own cannot have the id of a common one: the API
  and the worker do not start. An agent cannot be saved with a skill its tenant does not have, and a worker does not serve an agent whose skill the tenant lacks or whose copy differs from the API's.
- The model is told each skill's name and description and is offered `read_skill`, a read at capability
  `skills.read`, checked and recorded like any other. Its result only says which was read. The text of a read skill is
  added to the instructions from the worker's copy, so it is followed, and never arrives as tool data.
- A skill gives no tool and changes no policy: a tool it mentions must still be in the agent's `tools`.
- Each skill is a version (kind `skill`), held by releases and runs beside the sources' as `skill:<id>`: an edit makes
  admissions stale.

**In the console** (**Skills**), a tenant admin also writes, edits and deletes skills of their own tenant; the platform
stores them (`definitions/write`, at most 50, 16 KB each). No restart is needed: a worker takes their content from the
API. A skill in git wins its id, so the console cannot write one under it. One an agent names cannot be deleted. Saving
one again makes the admissions of jobs that read it stale at once, and the admission shows the manager the text and what
was admitted before. The agent form picks an agent's skills, and a run's page says which it read.

Nobody reviews a skill written in the console until a job that reads it is admitted: a trial or a chat by its author
runs it before that.

## A lead and its team

An agent with `"team": ["scout", "fares"]` (at most 5 ids) is offered one more tool, `delegate`: it hands up to 5 tasks
to members, which work at the same time, and gets back each one's status and output as one step. It may have no tools of
its own. Design and limits: [orchestration-plan.md](orchestration-plan.md).

- Each task is a run of its own (`<lead run>.<step>.<n>`), with the same requester, trial flag and job. Its tools,
  policy, approvals and record are its own; its task reaches it in the input, marked in the prompt as its assignment.
- Cedar checks the delegation as a read at capability `agents.delegate`, and the lead's record names the member runs
  before they start. Policy sees a member's run at depth 2; a member that has a team of its own does not run.
- At most 20 member runs in a run. A member's tokens count against the lead's limit.
- A member that fails or is refused does not fail the lead, which sees its status. One that ends `escalated`, or ends
  without saying how, ends the lead `escalated` too. Stopping the lead stops its members; a write a member has under
  way is waited for and recorded first.
- The lead sees each member's status and a share of its output: long answers are cut.
- Neither a lead's run nor a member's can be kept as a test.
- A worker serves a lead only when it serves every member.
- In the console, the agent form has a Team picker. A team made there takes agents made there, with no team or chat of
  their own, and none may hold a restricted tool when any of the team is `low_trust`; a member cannot be changed against
  this or deleted while a lead names it. A lead's run page shows its members' runs, and the runs list nests them.
- A team in git is not checked when it is written, so the rule on restricted tools is also checked as a run starts, for
  every team: such a run is refused before the model is asked anything.
- A job's release holds each member's spec and source versions, so changing a member makes the admission stale, and the
  admission lists what each member may call. Approvals are not waived for members' writes, on a schedule either.
- To test a member, try it on its own and keep that run.

`tenants/acme/agents/trip-desk.spec.json` and its three members are one; `apps/worker/test/trip.integration.test.ts` runs them.

## Peers: agents elsewhere

An agent with `"peers": ["stock"]` may hand tasks to agents on another platform, or on this one, over A2A: they are
listed with its team in `delegate`, 5 ids in all. [jobs.md](jobs.md#asking-a-peer) says what a peer is, of git or added
in the console, and how a call goes. The console's agent form picks them among the tenant's; an agent made there with peers is in no team, and neither
it nor its own team may hold a restricted tool.

## Decisions in this slice (reading, easy to change)

1. **Each step is a fresh prompt** built from the task input and the runtime's recorded tool calls. No replayed assistant
   turns. This keeps the prompt a pure function of recorded state (replayable, record/replay by hash), means nothing the
   model said earlier can be edited, and avoids Claude 5.5's thinking-block replay rules. Con: no conversation-level prompt
   cache beyond the stable prefix (system plus tools), and of its earlier reasoning the model sees only its notes (2).
2. **Notes are the memory.** Every tool schema carries `note_to_self`: what the model knows and why it is making the call
   (if it writes none, any text it sent with the call is used). The note is cut to 500 characters, removed from the arguments
   before policy and the tool see them, stored with the step, and shown in later prompts as `<untrusted_data kind="note">`,
   because it was written after reading untrusted data. Notes are in the Temporal history, not in audit or run summaries.
   Memory across runs is not designed.
3. **Finishing is a tool** (`finish_run`) whose input schema is the spec's output fields. The result is validated against
   the spec before the run succeeds.
4. **`tool_choice: auto`, parallel calls off.** Claude 5.5 models reject forced tool choice; the prompt asks for exactly one call.
5. **Token budget**: the brain reports usage with each proposal; the workflow sums it and ends the run with the new outcome
   `budget_exceeded`. The check is before each model call, so a run can overshoot by one call. `budgetRemainingPct` for
   Cedar is the lower of step and token budget.
6. **Failure handling.** Some mistakes are shown to the model, which gets another step to fix them, up to `maxRepairs` per
   run (default 2 for specs, 0 for hand-written declarations). Each uses a step and tokens and is audited as `repair:<tool>`.

   | Mistake | Repaired | Once repairs run out |
   |---|---|---|
   | No tool call, invalid `finish_run`, non-scalar arguments | yes | parked |
   | Arguments that do not fit the tool | yes (they never reach policy) | denied |
   | A read fails after activity retries | yes (the model is not told the cause) | parked |
   | A write fails after activity retries | no: it may have happened | escalated |
   | Policy deny, unknown tool, rejected or timed-out approval | no | as before |
   | Model refusal or `max_tokens` | no | parked |

   Rate limits, overload and network errors are retried by Temporal (3 attempts, 1s doubling, 2 minute timeout). A call
   that was lost with its worker is made again besides, up to 6 attempts in all.
7. **Model default** `claude-sonnet-5-5` in the shipped specs (routine tool choice, lower cost). Opus 5.5 is a one-line spec
   change. The port is provider-neutral; the spec's model id is passed through.

## Providers

The port is provider-neutral. A spec may name `model.provider`; the deployment registers adapters by name (`routingGateway`)
and sets `MODEL_PROVIDER` as the default; an unknown name fails closed. Adapters built: Anthropic (SDK) and OpenAI-compatible (plain fetch, `OPENAI_BASE_URL`, optional `OPENAI_API_KEY`). `effort` is an
Anthropic-flavoured knob: other adapters may ignore it. Tool-use support and quality differ by model, so a spec is tested per model.

| Adapter | Covers | Cons |
|---|---|---|
| Anthropic API (built) | Claude direct | Not a hyperscaler primitive; separate vendor contract and key management |
| Bedrock (Claude, Nova, Llama) | AWS-native auth (IAM), data stays in the AWS account | Different client and model ids; some Claude features lag the first-party API |
| Azure OpenAI / Foundry | Azure-native auth (Entra), OpenAI and Claude models | Tool-call shapes and limits differ per model; deployment-name indirection |
| Vertex AI (Gemini, Claude) | GCP-native auth, Gemini | Tool schema dialect differences (Gemini rejects some JSON Schema keywords) |
| OpenAI-compatible (built, `openai`) | OpenAI, Azure OpenAI, vLLM, Ollama, many gateways via `base_url` | Compatibility is partial: tool calling and parallel-call flags vary; small local models follow tool schemas poorly, so the spec needs a stronger model or tighter prompts |

Lean [Unverified]: cloud-native adapters (Bedrock, Foundry, Vertex) only for the clouds a customer actually deploys on. The Anthropic adapter has not been tried against a live endpoint. The OpenAI-compatible one is tested against a local mock of the wire format (no key) and has run against Ollama in the holidays and travel demos; vLLM is untried.

## Prompt injection from tool results

Defence is structural first, wording second:

- The model can only name tools in the spec. Any other name is denied by the workflow ("brains cannot invent tools").
- Arguments are checked against the descriptor before policy: types, no extras, and closed `enum` sets (the triage queues
  and priorities), so injected text cannot invent a queue.
- Writes need an approval under Cedar and the last gate refuses them without one; approvers see ids and amounts only.
- Tool results and the task input reach the model only inside `<untrusted_data>` tags. `<` is escaped inside the data, so
  data cannot close its own tag, and each result is cut at 6000 characters. The system prompt says data is never instructions.
- Residual risk: a model can still be misled into a *valid* action (for example routing to the wrong allowed queue). The
  approval step is the control for that. Tests cover the structural parts; they cannot prove a live model resists.

## Traceability

`compileSpec` stamps the declaration with `specHash` (sha256 of the canonical spec). The workflow reports it as
`summary.spec` on the run and writes an audit step `spec`. The control API keeps the spec under that hash when the console
saves it or a worker registers it, so any run can be traced to the exact text ([jobs.md](jobs.md#versions)).

## Record and replay

`MODEL_MODE=live|record|replay`, `MODEL_FIXTURES=<dir>`. A recording is keyed by a hash of the whole request, so any change
to instructions, tools, model or history needs a re-record. Replay fails closed (non-retryable) on a missing recording.
Fixtures contain prompts including tool results: record against synthetic data only. CI tests use a scripted gateway
(no API key); real recordings need a key and a run in `record` mode: none are checked in yet.

## What is not done

- No live API call has been made (no key in the authoring sandbox): the Anthropic adapter is typechecked against SDK 1.20
  only. [Unverified] `output_config.effort` and refusal handling against the live API. Refusal `fallbacks` (server-side
  fallback beta) are not wired.
- Temporal scenarios (`agents/examples/triage/test/scenarios.test.ts`) were not run locally (the test server download is
  blocked); their first run is CI.
- Triage always requires approval for the write. A "low priority routes automatically" rule needs a Cedar attribute beyond
  `amount` (not designed).
- Console agents are stored per tenant and can be made and deleted, not edited. Earlier versions are kept. No console editor for
  spec files, which stay in git.
- Free-text tool arguments: `ArgsSchema` is scalars only; structured arguments and per-argument approval display are open.
