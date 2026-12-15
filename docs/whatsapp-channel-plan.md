# Plan: WhatsApp as a channel, through Linq (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

**Goal (Luca, 2026-12-15):** a customer writes to a WhatsApp number; an agent of the platform answers in the same
chat, under the platform's governance (policy, release admission, the run record).

**Decided (Luca, 2026-12-15):**

1. The channel is **WhatsApp**, through Linq's WhatsApp API (not the iMessage API the SDK page documents; the signing is
   the same, the payloads and endpoints are not).
2. **The platform delivers the agent's chat messages.** The agent talks as in the console chat; no send tool, so no
   approval per reply.
3. **One run per conversation.** The first message starts a chat run, later messages from that customer go into it.

Everything below follows from these three. What is not decided is under [Open decisions](#open-decisions).

## What Linq gives us

From Linq's WhatsApp docs and its published OpenAPI contract (`https://whatsapp.messages.api.linqapp.com/v1/openapi.yaml`),
read on 2026-12-15. Not yet tried against a real account.

| Fact | Consequence |
| --- | --- |
| Webhooks follow Standard Webhooks: `webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,<base64>`, several space-separated), signed `{id}.{timestamp}.{raw body}` with HMAC-SHA256 under the base64 key behind `whsec_`. | A new signature check beside the CloudEvents and Stripe ones; the raw body, a 5-minute window, constant-time compare, any of the active secrets. |
| `message.received` carries the content (`data.message.parts`); the stream and the event log never do. With zero-day retention the webhook is the **only** place it ever appears. | Record the message when it arrives; a 2xx means "durably taken". |
| At-least-once, 15 s timeout, 9 attempts over about 19 to 37 hours, `410` is not retried, anything else is. Event `id` is the dedupe key. | Answer fast, make every step idempotent on the event id, and be careful what we answer on purpose (a 429 means hours of retries). |
| A `message.received` with attachments is held until they are captured (up to 10 minutes) and may arrive **after** later messages of the same chat (`data.seq_from` orders them). | Arrival order is not send order for attachment messages. We do not read attachments in v1, so this costs little. |
| One webhook endpoint per Linq organization (`POST /v1/webhook_endpoints`), signing secret shown once. | v1: one job per Linq organization. See [Open decisions](#open-decisions). |
| Reply: `POST /v1/chats/{chat}/messages`, `Idempotency-Key`, **one part per request**, `{"parts":[{"type":"text","body":"…"}]}`; `202` is acceptance, not delivery. | One request per message; the key makes a retry safe. |
| Free-form text only while the **customer window** is open (a customer message opens or extends it); outside it only approved templates. | A reply to a message we just received is inside it. A conversation that waits longer than the window cannot be answered with text. |
| A customer is an opaque id (a phone number in digits, or a username id such as `US.1349…`). | Never parse or log it as a number; it is the chat's identity, not a person's contact detail. |
| Inbound content kinds: `text`, `media`, `location`, `contacts`, `reaction`, `interactive_reply`, `unsupported`, … | v1 reads text; the rest becomes a marker the agent can see (below). |
| Beta, no SLA. | The channel adapter must fail visibly, and nothing may depend on delivery being certain. |

## The design in one picture

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer (WhatsApp)
  participant L as Linq
  participant H as Hook receiver (API, :8788)
  participant S as Store (Postgres)
  participant T as Temporal
  participant W as Worker (tenant's queue)
  C->>L: message
  L->>H: POST /hooks/{job} message.received (signed)
  H->>H: verify, dedupe, filter, throttle
  H->>S: find or claim the open conversation of (job, chat)
  alt no open conversation
    H->>T: start run (first message, channel = chat)
  else open
    H->>T: signal inbound (event id, text)
  end
  H-->>L: 202
  T->>W: agent step
  W->>W: say(agent, text): record, then send
  W->>L: POST /v1/chats/{chat}/messages (Idempotency-Key)
  L->>C: reply
```

### 1. The receiver (`format: "linq-whatsapp"`)

A third `format` of a job's `push`, in `hooks.ts` next to `cloudevents` and `stripe`. In order, as for the others: size
cap, job and admission, secret, **signature** (then the throttle, so an unauthenticated caller cannot use a producer's
budget), parse, type filter.

- **Signature.** `webhook-id` + `webhook-timestamp` + raw body, against every active secret of the store (current and
  `_NEXT`, so rotation works as it does for the others), within 300 s. The `whsec_` string is stored whole; the key is
  its base64 part. [Unverified] whether each retry is re-signed with a new timestamp: if Linq signs once, a retry after
  five minutes would fail the window forever. Settle it against the sandbox before relying on the window; the fallback is
  to accept an old timestamp when the event id is one we already hold (replay of a known event is harmless).
- **Filter.** Only `message.received`, `direction: "inbound"`. Every other kind is acknowledged with `200` and ignored
  (the spec says to ignore unknown kinds). Never `410` and never a `4xx` for a valid event we do not want: Linq retries
  them for hours.
- **Input.** The agent's first message is the event's text. The hook's `push.input` declaration (name and type) does not
  fit a chat, so a channel hook has a fixed mapping: `message` (text, or a marker, below). The job's own `input` stays.
- **Markers.** A part that is not text becomes plain data inside the message, such as `[the customer sent an image, which
  you cannot see]`, so the model decides what to say. One outbound path, nothing special-cased. A `reaction` is
  ignored. [Lean]
- **Throttle.** The existing per-hook bucket, plus one **per chat** (`perChatPerMinute`, a limit is required, as for the
  others). Over it the message is acknowledged and dropped with an audit entry: answering `429` would have Linq retry
  it for a day.
- **Capacity.** `maxConcurrent` counts open conversations. Over it a **new** conversation is acknowledged and dropped
  with an audit entry; an open one always gets its message. [Lean: see open decision 3.]

### 2. Conversations: one run per (job, chat)

**Table `channel_conversations`** (a numbered migration, never edited once released):

| column | |
| --- | --- |
| `tenant`, `job_id`, `chat_id` | the key, with `generation` |
| `generation` | 1, 2, … : each new conversation of a chat |
| `run_id` | the run, derived from the first event id (`hookRunId` style): the same event always names the same run |
| `first_event_id`, `created_at` | audit |

Primary key `(tenant, job_id, chat_id, generation)`. **No `status` column:** a conversation is open when its run is
running or waiting (`runs.status`), so nothing has to be kept in step with the workflow's end.

**Routing an inbound event**, all in the receiver, before it answers:

1. Read the highest generation of `(tenant, job, chat)`. If its run is open: **deliver** (3). If it is ended or there is
   none: **claim** generation + 1 with `INSERT … ON CONFLICT DO NOTHING`.
2. Claim won: start the run (`REJECT_DUPLICATE` makes a repeat harmless), then answer `202`.
3. Claim lost (two messages at once): read the winner's run and **deliver** to it.
4. A crash between claim and start is healed by Linq's retry: the claim exists, the start is repeated, it is idempotent.
5. **Deliver** can find the run just ended (the signal fails: workflow already completed). Treat as "ended" and go to the
   claim step with the next generation, with this same message as its first.

The run's **requester** is `channel:linq-whatsapp:<job>:<chat id>`: not a console user, never a phone number. Console
roles read these runs as any other (operators, approvers, tenant admins); nobody can answer in them from the console
(`runs/reply` is the requester's alone), so a human takeover is out of scope (see [Not in v1](#not-in-v1)).

### 3. Messages into a running conversation

The existing `message` signal answers one named question (`step`) and drops anything else. A WhatsApp customer sends
bursts and writes while the agent is still thinking, so a **second signal, `inbound`** `{ id, text }`, is added for
channel runs; the console chat is unchanged.

- The workflow keeps a queue of inbound messages and a set of ids seen (a repeated event is dropped).
- At `ask`, it waits for `queue.length > 0 || killed` (with the same idle timeout) and takes **everything queued, in
  order, as one reply**: a burst is one turn. Messages that arrived during the previous step are not lost; they are the
  reply to the next question.
- It is behind `patched("inbound-queue")`: runs under way replay as before ([Temporal rules](../CLAUDE.md)).
- The idle timeout of a channel conversation defaults to **the customer window (24 h)**, not the console's 30 minutes;
  past it the run ends `input_timeout`, and the next message opens a new conversation. [Lean]

### 4. Delivering the agent's messages (the `Channel` port)

- A run started from a channel has `channel: { kind: "linq-whatsapp", chat }` in its input, **fixed at start**. The agent
  never names a destination: a prompt-injected model can only speak to the person it is already talking to.
- `say` (from the agent) is the one place that sends: it **records the message first, then sends** (the same order as
  tool calls: what cannot be recorded is not done). It runs in the worker, already per tenant and holding that tenant's
  keys, and Temporal retries it.
- A new service `Channel` (port, like `Limits`), with the Linq adapter in a package of its own; `core.say` asks it. Tests
  and runs with no channel use a no-op. The adapter is wired where the worker builds its layers.
- **Idempotency key** `${runId}:${step}:${n}` (n for the parts of a long message), so an activity retry never sends a
  message twice.
- **Errors, two kinds.** Transient (network, 429, 5xx, honouring `Retry-After`): the activity fails and Temporal retries,
  bounded. Permanent (window closed, customer blocked, invalid): recorded in the run record as a `delivery` entry with
  a reason and **not retried**; the run goes on and waits. [Lean: see open decision 4.]
- **Long text.** Split on paragraph or sentence boundaries to the part limit (`GET /v1/parts/text` states it)
  [Unverified: the limit], one request per piece, each with its own key.
- **What is sent.** Only `ask_user` messages (and plain text in a conversation, which the brain already turns into one).
  The `finish_run` output is **not** sent. The prompt already tells the agent to say its answer and wait. [See open
  decision 1.]
- **The key.** A new binding slot kind `channel.<channel id>.apiKey` (beside `llm.*`, `mcp.*` and `db.*`), with a list of
  permitted channels per tenant in `config/scopes.json`, resolved **per job** through `/internal/bindings/resolve` like
  a database login. It is part of the job's release (a changed key binding makes the admission stale). The base URL is
  `LINQ_WHATSAPP_URL` (default Linq's), so tests point at a stand-in.

### 5. Security and abuse

| Risk | Answer |
| --- | --- |
| Forged or replayed webhook | Signature over the raw body, 5-minute window, constant-time compare; dedupe on the event id (at the hook, and in the workflow). |
| Another tenant's data in a reply | The run is of one tenant; its worker polls only that tenant's queue ([tenant isolation](dev-experience-plan.md#8-tenant-isolation-2026-12-15)); the destination is fixed at start. |
| Prompt injection by a customer | Text stays inside `<user_message>` tags (already). The limit is the agent's tools: a channel job's agent should be `low_trust` with read-only tools; any write still needs a console approval and hook runs never get waivers. Admission can **require** `low_trust` for a channel job [lean]. |
| Cost and flooding | Per-chat and per-hook rate limits, `maxConcurrent`, the agent's `maxSteps` and token budget, the idle timeout. All required fields of the job, none defaulted. |
| A customer's data in the record | The record holds content, append-only, **never erasable** ([run-record.md](run-record.md)). A customer can ask to be erased (GDPR). This is a real blocker for production: do item 5 of the assessment (an erasable record) first, or run a **pilot with consent** and no real customers. |
| Who can read a conversation | Whoever may read runs, as everywhere ([run-record.md](run-record.md)); item 4 of the assessment would narrow it. |
| The Linq key | `Redacted`, bound per job, never in a span, a log or the record. |

### 6. Console

- **Job form:** a format "WhatsApp (Linq)" under *When it runs*: the secret name, the per-chat limit, the idle timeout,
  and, once saved, the address to register at Linq (`…/hooks/<job id>`) and what to do with the secret it returns. The
  job's agent must talk with a person (today a conversation job refuses a webhook; this relaxes it for this format
  only, see `definitions.ts` and `docs/jobs.md`).
- **Runs:** a "WhatsApp" label and the chat's opaque id; the run page shows the customer's messages as it shows chat
  ones, read-only for everyone.

### 7. Observability

Audit entries (ids only, never content): `channel.inbound` (event id), `channel.dropped` (reason: throttle, capacity,
unsupported kind), `channel.delivered` / `channel.failed` (step, reason code). Spans on the hook and the send; a send
failing is a warning, not an error. Linq's own `message.sent/delivered/read/failed` events are ignored in v1.

## Contracts and code touched

| Where | Change |
| --- | --- |
| `packages/arc-runtime` | `inbound` signal and queue (patched); `RunInput.channel`; `Channel` service and `core.say` sending; `delivery` record entry (contracts). |
| `packages/contracts` | `RunEvent` kind `delivery`; run input `channel`; the job's `push` format and its fields. |
| `packages/control-api` | `linq-whatsapp` signature check and receiver path; `channel_conversations` table, store methods (memory and Postgres, one contract test); relax conversation + webhook in admission; bindings slot `channel.*`. |
| new `packages/arc-linq` (name lean) | Linq adapter: sender with idempotency and error classification, signature verifier, payload decoding. It alone knows Linq's wire format. |
| `apps/worker` | Wire the `Channel` layer; read the channel key. |
| `packages/testing` | A Linq stand-in: signs webhooks, records sends by idempotency key, injects failures. |
| `apps/console` | Job form, runs label. |
| docs | `jobs.md`, `run-record.md`, `config-scopes.md`, `CLAUDE.md`, a README for the demo. |

## Iterations

Each is merged on its own, with its tests green and CI green, as the earlier ones.

1. **L1: Inbound.** The receiver with the signature, filter, throttles; the conversation table and routing; the `inbound`
   queue in the workflow. *Done when:* against the stand-in, with real Postgres and Temporal and a scripted model:
   a first message starts a run; a burst of three while the agent works is one reply; a repeated event changes nothing;
   two messages at once start one run; a message after the run ended starts the next generation; a forged or stale
   signature is `401`; an unwanted kind is `200`.
2. **L2: Outbound.** `Channel` port, the Linq adapter, the key slot and scopes, errors. *Done when:* the agent's answer
   reaches the stand-in once, even when the activity is retried; a transient failure is retried and a permanent one is
   recorded and does not stop the run; the key never appears in a record, a span or a log.
3. **L3: Console and demo.** The job form, the label, `pnpm demo whatsapp` against the stand-in, the README. *Done when:*
   the browser test creates the job, the stand-in sends a message and the answer comes back.
4. **Live check** (needs you): a Linq sandbox key and a public HTTPS address (a tunnel to port 8788) to register as the
   webhook. This is where the [Unverified] items above get settled.

## Not in v1

Human takeover; templates outside the window (a closed window ends the reply attempts); attachments, voice and location
as content; delivery and read receipts; several jobs on one Linq organization (a dispatcher by number); iMessage (the
adapter is built so a second channel is a new package and a payload mapping, not a rewrite); a tenant's own
unsubscribe or opt-in handling.

## Open decisions

1. **The final message.** Should the `finish_run` output's `answer` (when it has one) be sent as the last message of the
   conversation? Lean: yes, only if it is a string field named `answer`. Without it a run that ends by idle timeout or
   by the agent's own decision ends in silence.
2. **One job per Linq organization** (Linq allows one endpoint per organization). Lean: accept it for v1, and say so
   on the job form. A dispatcher by receiving number is the next step.
3. **Over capacity.** Acknowledge and drop with an audit entry (lean), or answer `429` and let Linq retry for up to a
   day? Dropping loses a customer's message; retrying answers them hours late and keeps load on the receiver.
4. **A permanent send failure** (window closed, blocked): record and go on (lean), or end the run `escalated` so a person
   sees it in the console?
5. **The pilot's data.** Real customers before the record is erasable? Lean: no; a pilot with consenting people, and the
   erasable record first.
6. **`low_trust` required** for a channel job's agent, enforced at admission? Lean: yes.
7. **Idle timeout** of 24 h (the window), or shorter, with the cost of a waiting run held that long.

## Risks

- Linq's WhatsApp API is beta with no SLA, and the details marked [Unverified] come from its documents, not from a run.
- The workflow change (queue) is the one that can break runs under way: it gets a replay test against a history recorded
  with the current code, as in iteration 1.
- A public hook port is a new exposure: the receiver is the first thing the internet reaches. It must stay stateless
  apart from the throttles, fast, and fail closed.
- Per-chat throttles and the conversation table live in one API process or one database; several API instances share the
  table but not the buckets (the same gap as the existing hooks, assessment item 8).
