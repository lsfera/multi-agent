# Scheduled job input: pull and push (DRAFT proposal, nothing built)

Items marked [Unverified] or "lean" are not decisions. Luca's requirements so far: scheduled input can be **pull** or **push**;
pull needs connectors developed or adopted; push needs an integration hook (webhook) that takes care of **authentication,
scalability, throttling and parallelisation**.

Today a job has fixed input only (`input` in the job file).

## Pull: the agent fetches its own work

The job has no (or minimal) input. When the schedule fires, the agent calls a read tool from its catalog, for example
`tickets.next_unassigned`, and works on what comes back. Nothing new in the runtime: it is a connector.

- **Develop**: a catalog connector (descriptor with side effect, classification, capability; implementation) per source system.
  Full control of policy attributes. Cost: one per system.
- **Adopt**: an MCP client adapter that turns tools of an existing MCP server into catalog entries. Descriptors must still be
  written or reviewed by us, because the server's own annotations are not trusted for policy [lean]. Cost: a trust and
  sandboxing story for third-party servers; not assessed.
- Cons of pull in general: a run that finds nothing is a wasted (cheap) run; the agent decides what to take, so "which item"
  is not in the audit unless the tool result is.

## Push: a producer hands the run its input

`POST /hooks/{jobId}` on a separate **hook ingress**, not the console API (different callers, different scaling, no console auth).

| Concern | Proposal | Cons / open |
| --- | --- | --- |
| Authentication | Per-hook HMAC-SHA256 over timestamp + body (`X-Signature-256`, `X-Timestamp`, 5 minute replay window), secret per hook in the secret store, rotation with two active secrets. Alternative for machine callers: OIDC client-credentials JWT, same verifier as the console. | HMAC needs the raw secret at the ingress. mTLS is a third option, heavier for callers. |
| Idempotency | Caller's delivery id header becomes the workflow id (`hook-{jobId}-{deliveryId}`); Temporal rejects duplicates. A redelivery is a 200 with the same run id. | Callers without a delivery id get a body-hash id [lean]. |
| Scalability | Ingress is stateless: authenticate, validate, **start the workflow (durable), return 202** with the run id. No agent work inside the request. Scale instances horizontally; Temporal absorbs bursts as a backlog. | Backlog depth needs a limit and an alarm, or a slow worker hides an outage. |
| Throttling | Token bucket per hook at the ingress, 429 with `Retry-After`. Body size cap (for example 64 KiB). | Per-instance buckets are approximate; an exact global limit needs shared state (Redis or Postgres) [Unverified]. |
| Parallelisation | Per-job cap on concurrent runs. Options: (a) Temporal worker/task-queue limits (coarse, per worker, not per job); (b) a per-job dispatcher workflow that starts runs up to N and queues the rest (exact, more code); (c) reject over the cap with 429 (simplest, pushes retry to the caller). | (b) is the right shape but is new runtime code. Lean: (c) first, (b) when a producer cannot retry. |
| Payload | Decoded against a schema declared in the job file (`push.input`), scalars only like tool arguments. Fields map to run input. The raw body is never kept in audit; ids and amounts only. Text fields reach the model only as `<untrusted_data>`. | Free text from an external system is the prompt injection entry point: the approval and policy gates are the control, not filtering. |
| Governance | A hook is live only while the job is admitted and the admission is current (same staleness rule). Runs started by a hook have no human present, so they are treated like scheduled runs: the manager's per-tool approval waivers apply, nothing else. Hook secrets are a manager action (`jobs/admit`-level), audited. | Whether hook runs should share the schedule waivers or have their own list is a question for Luca. |
| Observability | Metrics per hook: accepted, rejected (auth, replay, size, schema), throttled, duplicates. Rejections are audited without payload. | |

## Questions for Luca

1. Build order: pull first (connectors), push first (webhook), or a thin slice of each?
2. Pull: develop connectors by hand first, or start with an MCP adapter?
3. Push authentication: HMAC first, JWT first, or both?
4. Hook runs: share the schedule waivers, or no waivers for hooks until asked?
