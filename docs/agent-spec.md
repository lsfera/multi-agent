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

- **Spec** (`packages/arc-llm/src/spec.ts`, decoded with Effect Schema): id, instructions, tool names, output fields,
  limits (`maxSteps`, `approvalTimeoutMs`, optional `maxTotalTokens`, `maxRepairs` and `inputTimeoutMs`), model (`id`,
  `maxTokens`, `effort`), optional `conversation`.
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

`apps/worker` serves every `*.spec.json` in `agents/specs` (`AGENTS_DIR`; read through the configuration port), and every
agent made in the console under **Agents**, whose tools all come from API integrations saved there:

```sh
pnpm --filter @agent-platform/worker start
```

A new scenario is then an integration, an agent and a job, as files (the spec, and a job in `jobs/`) or all in the
console ([jobs.md](jobs.md)): no TypeScript.

- A tool is named `<integration>.<operation>`, as the wizard shows it.
- The spec picks its model: `"model": { "provider": "ollama" | "anthropic" | "openai", "id": "..." }`.
- The worker serves one tenant (`TENANT`). An agent whose integration or operation is missing is left out, with a
  warning; while no agent can be served, the worker waits.
- It looks for changes to spec files, console agents and integrations every 5 s, and starts its Temporal worker again
  when what it serves changes. Calls under way are finished first (up to 2 minutes, also when the process is stopped);
  new work waits until then. A run whose agent or integration changed then stops ([jobs.md](jobs.md#versions)).
- A spec file that cannot be read or is not a valid spec is reported once, and the worker keeps serving the last set of
  files that was good until it is fixed.
- Database queries, catalog MCP servers, keys per job and recorded model runs are not served by this worker; the example
  workers still cover those.

## Talking with a person

An agent with `"conversation": true` is offered one more tool, `ask_user`: it says something to the person who started
the run and waits for the answer. Each exchange is a step like a tool call, so the next prompt is built from them as
from any other result, with what the person said in `<user_message>` tags. Who may answer, what is recorded and the
limits are in [run-record.md](run-record.md#chat). `agents/specs/travel-assistant.spec.json` is one.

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

   Rate limits, overload and network errors are retried by Temporal (3 attempts, 1s doubling, 2 minute timeout).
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
