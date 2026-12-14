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

## Pay in Stripe's test mode

The same chat can make a real payment page with Stripe instead of the made-up invoice. It calls Stripe's own API, which
the platform takes as it is: no code, only choices in an integration ([`demo-stripe.json`](demo-stripe.json)).

- **Integration `stripe`**: one operation, `POST /v1/checkout/sessions`, from [`stripe-openapi.json`](stripe-openapi.json),
  a cut of Stripe's published description (theirs is over the 1 MiB upload limit). The body is form encoded. The agent
  gives three values: `flight`, `amount` in dollars (sent in cents) and `email`. Mode, currency, quantity and the
  return address are fixed. The agent sees only the session's id, link, total, currency and status.
- **Agent** [`travel-stripe`](../../specs/travel-stripe.spec.json) and **job** [`travel-stripe-chat`](../../../jobs/travel-stripe-chat.job.json).
- **Key**: in Stripe's dashboard, in a sandbox (test mode), make a restricted key that may only write Checkout
  Sessions. Put it in `.env` at the repository root as `SECRET_STRIPE_ACME=rk_test_...`, never in a chat or a file in
  git. `config/scopes.json` lets the secret `stripe-acme` be sent to `api.stripe.com` only.

Then pick **Demo: travel chat with Stripe** in Run and Debug, and chat as before (approve as Alice). The link opens
Stripe's hosted page; pay with a test card such as `4242 4242 4242 4242`.

What differs from the made-up API, and matters:

- **Stripe charges the amount it is sent.** The made-up API refuses a price that is not the flight's; Stripe cannot
  know the flight. Here only the approver checks the price against the flights shown.
- **The tenant's limit (1000 unless a tenant admin changes it) is in dollars,** because policy sees the amount before
  it is turned into cents. It has no idea of currency.
- A test of this agent kept from a run answers from the recording and does not reach Stripe.
- [Unverified] Stripe's acceptance of these exact fields and of `http://localhost` as the return address has not been
  tried with a real key yet. The tests send them to a stand-in that reads them as Stripe documents them.

## Things to try

- **The hard cap:** ask for the business fare. It costs more than the tenant's limit (1000 unless changed), so policy
  denies the call whoever approves. As Carol, raise the limit in **Tenant settings** and ask again: now it needs an
  approval. Lower it during a chat and the next invoice is refused. Turn it off and the business fare waits for an
  approval like any other.
- **Read the record:** in the history, open a *model* entry to see the prompt the model was given and what it answered
  ([run-record.md](../../../docs/run-record.md)). **Download JSON** saves the whole run.
- **Traces:** set `TRACE_UI_URL` and the OpenTelemetry variables to link the run to its trace
  ([observability.md](../../../docs/observability.md)).

## What this does not show

- The invoice pays for nothing, and the API keeps invoices in memory.
- The amount policy checks is the one the model sent. It means something only because this API refuses a price that is
  not its own. An API that takes the caller's price would let a model understate it.
- A small local model can get a step wrong. The platform controls what may be called, not whether the answer is good.
