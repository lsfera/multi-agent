# Demo: plan a trip in a chat

You tell an agent which city you want to visit. It finds events, searches flights and makes an invoice, asking you as it
goes. Beside the chat, the console shows the run: a timeline, every model and tool call, and the approval.

All of the data is made up: the events, the airlines, the prices and the invoice come from a small API in this folder.

- **Agent** (in [`agents/specs/travel-assistant.spec.json`](../../specs/travel-assistant.spec.json)): its instructions in
  plain English, three tools, `"conversation": true`, and its model.
- **Job** (in [`jobs/travel-chat.job.json`](../../../jobs/travel-chat.job.json)): what a person starts.
- **API** ([`src/api.ts`](src/api.ts), described by [`openapi.json`](openapi.json)): two reads, and one `POST` that makes
  an invoice. No TypeScript is needed to use it from the platform.
- **Model:** [Ollama](https://ollama.com) on your machine.

## Run it

1. On your machine, start Ollama and get the model: `ollama pull qwen3.8:27b-mlx`.
2. Open this repository in the dev container.
3. Stop any control API, console or worker you started earlier.
4. In VS Code, open **Run and Debug**, pick **Demo: travel chat** and press **F5**.
5. When the *Set up: travel chat demo* terminal says **READY**, sign in to <http://localhost:5173> as **Dave**, open
   **Chat** and write, for example: `What is on in Melbourne in April? I'd fly from Auckland.`

Answer what the agent asks. When it is ready to make the invoice, the chat shows the tool and its arguments and waits.

- **Separation of duties** is on: Dave started the run, so Dave cannot approve it. In another browser window, sign in as
  **Alice** and approve the `travel.createInvoice` card under **Approvals**. The `payments.refund` card there is demo
  data with no run behind it: deciding it fails.
- **To confirm in the chat itself**, sign in as **Carol** first and turn separation of duties off under **Tenant
  settings**.

Open the invoice link the agent gives you, then tell it you need nothing else: the chat ends and the run has a result.

Without the launcher:

```sh
pnpm --filter @agent-platform/travel-example api                                   # the made-up API, port 8899
JOBS_DIR="$PWD/jobs" pnpm --filter @agent-platform/control-api dev
pnpm --filter @agent-platform/console dev
REST_INTERNAL_HOSTS=localhost pnpm --filter @agent-platform/worker start           # localhost is refused otherwise
pnpm --filter @agent-platform/worker demo-test ../../agents/examples/travel/demo.json
```

## Things to try

- **The hard cap:** ask for the business fare. It costs more than 1000, so policy denies the call whoever approves.
- **Read the record:** in the history, open a *model* entry to see the prompt the model was given and what it answered
  ([run-record.md](../../../docs/run-record.md)). **Download JSON** saves the whole run.
- **Traces:** set `TRACE_UI_URL` and the OpenTelemetry variables to link the run to its trace
  ([observability.md](../../../docs/observability.md)).

## What this does not show

- The invoice pays for nothing, and the API keeps invoices in memory.
- The amount policy checks is the one the model sent. It means something only because this API refuses a price that is
  not its own. An API that takes the caller's price would let a model understate it.
- A small local model can get a step wrong. The platform controls what may be called, not whether the answer is good.
