# Run record and chat (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

The console shows one run on one page: what it was given and answered, a timeline, every model and tool call with its
content, the approvals and the audit log. It is built from the **run record**, which the platform keeps itself. It does
not read the telemetry ([observability.md](observability.md)), so it is there with tracing off.

## What is recorded

| Event | Written | Holds |
| --- | --- | --- |
| `input` | when the run starts | agent, requester, task input |
| `model` | after each step is decided | every model call (system prompt, prompt, tools offered, reply, tokens, worker or box) and what was read from it, or why nothing could be |
| `policy` | when a tool call is checked | tool, arguments, and the decision or why there is none |
| `approval` | when one is asked for | tool, arguments, amount |
| `tool_call` | **before** the call | tool, arguments, approved, idempotency key |
| `tool_result` | after the call | the result, or that it failed |
| `message` | for each thing said in a chat | who said it, and the text |
| `would_write` | when a [trial](jobs.md#trials) reaches a write, instead of the call | tool, arguments |
| `not_recorded` | when a [test](jobs.md#tests-kept-from-runs) needs what its recording does not have | a call, a reply or an approval; tool, arguments |

The audit log is unchanged (ids and amounts only) and is shown on the same page.

A trial's run is marked `trial` (column `runs.trial`, migration 13) and, when it stops at a write, ends `succeeded` with
outcome `would_write`. The console shows that write in the timeline, the event history and the chat, as the call that
was not made.

A test's run is a trial too, with the test's version in its summary (`test`). Its `tool_call` entries are `replayed`:
the answer that follows comes from the recording and nothing was called. When the recording runs out it writes
`not_recorded` and ends with outcome `unrecorded`.

Each entry is either an outcome or a problem, never both: `model` has a proposal or a problem, `policy` a decision or a
problem, and `tool_result` is `ok: true` with a result or `ok: false` with a problem. An entry's id is the run, the
activity, the attempt and the entry's number within that attempt, so a request sent twice stores it once. Entries are
decoded when they are read back, as when they are written.

Programs record through the `Recorder` service, which they require: the activities give each attempt its own, and a
program run outside a run (a test) must be given `RecordNone`. A write that fails is a `RecordFailed` error, which the
workflow tells apart from a failure to report the run's status (`ReportFailed`).

## Rules

- **The record holds content**: prompts, replies, tool arguments and results, and what people typed. It is the second
  exception to "ids and amounts only", after traces. `TELEMETRY_CONTENT=off` does not affect it. A text over 100,000
  characters is cut and marked.
- **Nothing runs unrecorded.** The step that does a thing writes its record. When that fails, the step is retried and
  then the run stops, with `record` in the audit log: `parked`, or `escalated` when a write may have happened. What needs
  only the control API (the record, the audit log, the policy check, an approval's request) is tried for about three
  minutes, so a restart or a deployment of the API, or of its database, ends no run. A tool call waits for the API some
  two minutes, and a model's answer is kept until it is recorded, so that it is not paid for twice. A tool that fails by
  itself is asked three times. A write that may be sent only once (`idempotency: "none"`) waits for nobody: it is escalated.
- **A run started by a person is on record at once** (a job's run, a trial, a test), as `running`, or `queued` where a
  limit may make it wait ([jobs.md](jobs.md#how-many-runs-at-once)), before a worker has reported it: it can be opened
  and killed also when no worker is there to take it up.
- **Append only.** PostgreSQL refuses to update, delete or truncate it (migration 11). So **nothing can be erased**: a
  secret or personal data typed into a chat stays. The one exception is a whole tenant that has moved to another
  installation, which takes its record along: what it left is erased by a command of its own, and what went is listed
  ([hosts.md](hosts.md#moving-a-tenant)). Without `DATABASE_URL` it is in memory and lost on restart.
- **Anyone who may see a run sees its content** (Luca): the tenant's approvers, operators and administrators, and the
  person who started it (Cedar `runs/read`). There is no narrower permission for content.
- Error messages are not recorded, only our own words for what went wrong, because an error can quote a credential.

## Reading it

**Runs**, then a run. **Pause updates** holds the page still, **Download JSON** saves what is on it, and operators and
administrators can kill a run from it. The API is `GET /api/runs/<id>`.

Set `TRACE_UI_URL` on the control API (Compose: `http://localhost:16686`) to link a run to its trace. The trace is there
only if export is on.

## Chat

An agent with `"conversation": true` in its spec (in the console, *It talks with a person*) is also offered `ask_user`:
the run waits (`waiting input`) until the person answers. **Chat** lists the admitted jobs of such agents that your role
may run, and your earlier chats. The run page is beside the conversation.

- **Only the person who started a run may answer in it or end it.** No role lets one person speak for another. An answer
  names the question it answers, so a second send or a stale page answers nothing else (409). At most 4000 characters.
- With no answer within `limits.inputTimeoutMs` (30 minutes if the spec says nothing) the run ends `input_timeout`. The
  question's `message` carries that time (`waitMs`), and the chat says how much of it is left.
- What the person writes reaches the model in `<user_message>` tags: it says what they want, and cannot change the
  instructions, the tools or the policy.
- A write that needs approval shows as a card in the chat. Someone who may approve it confirms there or under
  **Approvals**. With separation of duties on (the default) that is not the person who started the run.
- Such a job starts by hand only: admission refuses a schedule or a webhook, which have nobody to answer.
- Each question is a step, so give the agent enough `maxSteps` (the console suggests 20).

The travel demo shows all of it: [`agents/examples/travel`](../agents/examples/travel/README.md).

## Gaps

- **Not tamper-evident.** Entries cannot be changed through PostgreSQL's triggers, but they are not signed or chained,
  and a database administrator can drop the triggers.
- Workers send the record with their tenant's ingest credential, which may add entries only to runs that tenant
  reported. Whoever holds it can still **add** entries to those runs, and the development credential is tied to no
  tenant.
- No retention, export schedule or search across runs. Retention was left open for the prototype (Luca).
- A run's whole record is sent to the page at once. Long runs with large results will make it slow. [Unverified]
- Temporal history and traces hold much of the same content, each with its own access rules.
