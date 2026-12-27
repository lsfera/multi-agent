# Traces and logs (DRAFT)

Every agent run is one OpenTelemetry trace, made of spans and log records from the worker and the control API.

## Turn it on

Set on the worker and the control API (nothing is exported otherwise):

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318   # from the host: http://localhost:4318
export OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
```

Traces go to Jaeger (http://localhost:16686). The Compose collector prints logs to its own output and does not keep
them. Restart it after a change to `deploy/compose/otel-collector.yaml`.

## Find a run

The trace id is derived from the run id (`runTrace` in `arc-runtime`), so nothing has to be passed between processes:

```sh
printf 'trace:%s' "$RUN_ID" | sha256sum | cut -c1-32
```

The root span `agent.run` covers only the start of the run, so its duration is not the run's duration.

## What is recorded

| Span or log | Answers |
| --- | --- |
| `agent.run`, `arc.activity.*` | which agent, tenant, requester and spec; each step and Temporal attempt |
| `gen_ai.chat` | model, provider, tokens, finish reason, hash of the request and of the response; `arc.runtime=box` when a box ran it (`docs/box.md`) |
| `cedar.authorize` | principal, action, resource, decision, determining policies, hash of schema and policies |
| `arc.checkPolicy` | allow, deny or require approval; amount, budget, tool descriptor hash |
| `arc.callTool` | side effect, approved, idempotency key, hash of arguments and of result |
| log `audit` (worker), `audit recorded` (control API) | every audit entry: run, step, outcome |
| log `authorization` (control API) | who was allowed or refused which console action (allowed reads are debug only) |
| log `run status` | each change of a run's status |

## What is measured

With `OTEL_METRICS_EXPORTER=otlp` the control API also says, every 15 s, how much each pool of worker machines has to do:
`agent_platform.pool.runs_at_work`, a gauge with the attribute `pool`
([hosts.md](hosts.md#pools-of-worker-machines)). A count and a pool's name, and nothing of any tenant.

And `agent_platform.events.parked`: how many events a handler failed on too often
([domain-events.md](domain-events.md#looking-at-parked-events)). **It should be 0: set an alarm on anything else.** They
are tried again every 10 minutes, so it goes back to 0 by itself once the cause is mended. With
several APIs each says the same number.

## Content is captured by default

Spans also carry what was said and done, so a run can be read back. Set `TELEMETRY_CONTENT=off` on the worker and the
control API to keep only ids, outcomes, amounts and hashes.

| Attribute | Content |
| --- | --- |
| `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.tool.definitions` | the prompt, including ticket text and tool results |
| `gen_ai.output.messages` | the model's reply, its chosen call and note |
| `arc.content.run.input`, `arc.content.proposal` | the task input and each proposed step |
| `arc.content.tool.arguments`, `arc.content.tool.result` | what a tool was sent (also for denied calls) and returned |
| `arc.content.approval.reason` | the approver's reason |

Each value is cut at 100,000 characters.

**This is customer data in the trace store.** The Compose Jaeger has no sign-in, so anyone who can reach it can read it.
Before real data: put traces in a store with access control and retention, or turn capture off. A collector can also
drop or reroute the attributes above by name.

Logs, audit entries and run summaries never carry content. Error messages are removed from spans, leaving the kind of
error, because they can quote credentials.

## Limits

- **Not the audit record.** Export is best effort: buffered, dropped if the collector is down or the process is killed.
  The append-only audit table is the record; telemetry is for following and correlating. What was said and done is also
  kept in the database, whatever `TELEMETRY_CONTENT` says: the run record ([run-record.md](run-record.md)).
- Content also exists elsewhere, unencrypted: Temporal history (arguments, results, notes, error causes) and the worker's
  console output (error causes).
- Older error logs in the control API (backing system failures) still include the cause.
- Requests from the worker to the control API, and MCP server calls, are not linked by trace context headers.
- Not covered: the installer.
