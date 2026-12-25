# Demo: plan a trip in a chat

You tell an agent which city you want to visit. It finds events, searches flights and makes an invoice, asking you as it
goes. Beside the chat, the console shows the run: a timeline, every model and tool call, and the approval.

All of the data is made up: the events, the airlines, the prices and the invoice come from a small API in this folder.

- **Agent** (in [`tenants/acme/agents/travel-assistant.spec.json`](../../../tenants/acme/agents/travel-assistant.spec.json)): its instructions in
  plain English, three tools, `"conversation": true`, and its model.
- **Job** (in [`tenants/acme/jobs/travel-chat.job.json`](../../../tenants/acme/jobs/travel-chat.job.json)): what a person starts.
- **API** ([`src/api.ts`](src/api.ts), described by [`openapi.json`](openapi.json)): two reads, and one `POST` that makes
  an invoice. No TypeScript is needed to use it from the platform.
- **Model:** [Ollama](https://ollama.com) on your machine.

## Run it

1. On your machine, start Ollama and get the model: `ollama pull qwen3.8:27b-mlx`.
2. Open this repository in the dev container.
3. Stop any control API, console or worker you started earlier.
4. Run `pnpm demo travel` in a terminal. It starts the control API, the worker, the console and this API, then sets
   up the demo; Ctrl-C stops them all. (Or, in VS Code, pick **Demo: travel chat** in **Run and Debug** and press **F5**.)
5. When it says **ready**, sign in to <http://localhost:5173> as **Dave**, open **Chat** and write, for example:
   `What is on in Melbourne in April? I'd fly from Auckland.`

`pnpm demo` keeps its data between restarts in a database of its own, `platform_demo`, on the dev container's
PostgreSQL: runs, approvals and what you change in the console are still there next time. `--fresh` empties it first,
`--memory` keeps nothing. Schedules of admitted jobs stay in the dev container's Temporal.

Answer what the agent asks. When it is ready to make the invoice, the chat shows the tool and its arguments and waits.

- **Separation of duties** is on: Dave started the run, so Dave cannot approve it. In another browser window, sign in as
  **Alice** and approve the `travel.createInvoice` card under **Approvals**.
- **To confirm in the chat itself**, sign in as **Carol** first and turn separation of duties off under **Tenant
  settings**.

Open the invoice link the agent gives you, then tell it you need nothing else: the chat ends and the run has a result.

Without the launcher:

```sh
pnpm --filter @agent-platform/travel-example api                                   # the made-up API, port 8899
pnpm --filter @agent-platform/control-api dev
pnpm --filter @agent-platform/console dev
REST_INTERNAL_HOSTS=localhost pnpm --filter @agent-platform/worker start           # localhost is refused otherwise
pnpm --filter @agent-platform/worker demo-test ../../agents/examples/travel/demo.json
```

## Pay in Stripe's test mode

The same chat can make a real payment page with Stripe instead of the made-up invoice. It calls Stripe's own API, which
the platform takes as it is: no code, only choices in an integration ([`demo-stripe.json`](demo-stripe.json)).

- **Integration `stripe`**: two operations, `POST /v1/checkout/sessions` and the read of one session, from [`stripe-openapi.json`](stripe-openapi.json),
  a cut of Stripe's published description (theirs is over the 1 MiB upload limit). The body is form encoded. The agent
  gives three values: `flight`, `amount` in dollars (sent in cents) and `email`. Mode, currency, quantity and the
  return address are fixed. The agent sees only the session's id, link, total, currency and status.
- **Agent** [`travel-stripe`](../../../tenants/acme/agents/travel-stripe.spec.json) and **job** [`travel-stripe-chat`](../../../tenants/acme/jobs/travel-stripe-chat.job.json).
- **Key**: in Stripe's dashboard, in a sandbox (test mode), make a restricted key that may only write Checkout
  Sessions. Put it in `.env` at the repository root as `SECRET_STRIPE_ACME=rk_test_...`, never in a chat or a file in
  git. `config/scopes.json` lets the secret `stripe-acme` be sent to `api.stripe.com` only.

Then run `pnpm demo travel-stripe` (or pick **Demo: travel chat with Stripe** in Run and Debug), and chat as before
(approve as Alice). The link opens Stripe's hosted page; pay with a test card such as `4242 4242 4242 4242`.

After paying, Stripe returns you to a page of the made-up API (`http://localhost:8899/paid`). Go back to the chat and
write that you have paid: the agent reads the session from Stripe and says whether it is paid. The chat does not change by
itself, and checking a payment books nothing.

### Paid, then booked: Stripe starts a run

Once the page is paid, Stripe sends `checkout.session.completed` to a webhook, and that starts a second agent that
books the flight. Nobody starts it by hand.

- **Job** [`travel-paid`](../../../tenants/acme/jobs/travel-paid.job.json): `push` with `format: "stripe"`, so the platform checks
  the event as Stripe signs it (`Stripe-Signature`, with the endpoint's `whsec_` secret, at most 5 minutes old). It
  copies three fields of the session into the run: its `id`, `client_reference_id` (the flight, which the chat put
  there) and `amount_total`.
- **Agent** [`travel-paid`](../../../tenants/acme/agents/travel-paid.spec.json): one tool, `travel.confirmBooking`, a write. A run
  started by a webhook gets no approval waiver, so a person approves the booking (as Alice).
- **Once only:** the event id names the run, so an event Stripe sends again starts nothing; the API also books a payment
  once, whatever key a request carries.

Stripe cannot reach your machine by itself. Use either a tunnel or the Stripe CLI; each has its own signing secret.

**With [ngrok](https://ngrok.com)**, so that Stripe calls the webhook itself:

1. With the demo running, run `ngrok http 8788` on your machine. Port 8788 takes webhooks only: the console's API is not
   on it. If ngrok cannot connect, check that your editor forwards 8788 from the dev container.
2. In Stripe's dashboard, in the same sandbox as your key, add a webhook endpoint with the URL
   `https://<your ngrok address>/hooks/travel-paid` and the event `checkout.session.completed`.
3. Put that endpoint's signing secret (`whsec_...`) in `.env` as `SECRET_HOOK_ACME_STRIPE` and start the demo again.

If the ngrok address changes, change the endpoint's URL. When no run appears, the endpoint's deliveries in Stripe show
the answer: 401 is a signing secret that does not match, 404 a wrong path or a job not yet admitted, 503 a secret that
was not loaded.

**With the [Stripe CLI](https://docs.stripe.com/stripe-cli)**, which forwards the events without a tunnel:

```sh
stripe listen --events checkout.session.completed --forward-to localhost:8788/hooks/travel-paid
```

It prints a signing secret (`whsec_...`). Put it in `.env` as `SECRET_HOOK_ACME_STRIPE` and start the demo again.
`config/scopes.json` lists `hook-acme-stripe` among the secrets acme's webhooks may use (`hookSecrets`).

What differs from the made-up API, and matters:

- **Stripe charges the amount it is sent.** The made-up API refuses a price that is not the flight's; Stripe cannot
  know the flight. Here only the approver checks the price against the flights shown.
- **The tenant's limit (1000 unless a tenant admin changes it) is in dollars,** because policy sees the amount before
  it is turned into cents. It has no idea of currency.
- A test of this agent kept from a run answers from the recording and does not reach Stripe.
- [Unverified] Stripe's acceptance of these exact fields and of `http://localhost` as the return address has not been
  tried with a real key yet. The tests send them to a stand-in that reads them as Stripe documents them.
- [Unverified] The webhook has not received an event from Stripe itself yet. A test sends one signed as Stripe
  documents it and follows it to the booking, on the real worker.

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

## A team: two travellers, one lead

`pnpm demo trip` (or **Demo: team trip** in Run and Debug) sets up a lead agent (`trip-desk`) and its team (`scout`, `fares`, `billing`), with a traveller
directory and a time server as third-party MCP servers in containers, so it needs Docker. It reads the public holidays
from a real API. Sign in as **Dave**, open **Chat** and write:

> Ana and Ben are going to the Yarra Jazz Week in Melbourne. Pick a travel day that is not a public holiday, find each
> the cheapest economy flight, and invoice them.

The fare searches also compare prices with Skiplagged's public server (real market fares, which cannot be invoiced; its
terms have not been reviewed, see [docs/mcp.md](../../../docs/mcp.md)). The answer gives each invoice's link and that
fare. Approve the four requests as **Alice** (an invoice and a register entry for each traveller); each member's run opens from
the lead's. Or let a script play both people and print which facts held:
`pnpm --filter @agent-platform/worker trip-check`. The design is in
[docs/orchestration-plan.md](../../../docs/orchestration-plan.md).
