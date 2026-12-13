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
| `gen_ai.chat` | model, provider, tokens, finish reason, hash of the request and of the response |
| `cedar.authorize` | principal, action, resource, decision, determining policies, hash of schema and policies |
| `arc.checkPolicy` | allow, deny or require approval; amount, budget, tool descriptor hash |
| `arc.callTool` | side effect, approved, idempotency key, hash of arguments and of result |
| log `audit` (worker), `audit recorded` (control API) | every audit entry: run, step, outcome |
| log `authorization` (control API) | who was allowed or refused which console action (allowed reads are debug only) |
| log `run status` | each change of a run's status |

## Content is left out

Spans and the logs above carry ids, outcomes, amounts and hashes: no prompts, model notes, tool arguments, tool results
or approval reasons. Error messages are removed from spans, leaving the kind of error. A hash of a short or guessable
value can be reversed by trying values.

## Limits

- **Not the audit record.** Export is best effort: buffered, dropped if the collector is down or the process is killed.
  The append-only audit table is the record; telemetry is for following and correlating.
- Content still exists elsewhere, unencrypted: Temporal history (arguments, results, notes, error causes) and the worker's
  console output (error causes).
- Older error logs in the control API (backing system failures) still include the cause.
- The exact prompt and reply are not stored anywhere, only their hashes (and, with `MODEL_MODE=record`, the fixtures).
- Requests from the worker to the control API, and MCP server calls, are not linked by trace context headers.
- Not covered: the installer.
