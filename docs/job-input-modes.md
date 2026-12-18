# Scheduled job input: pull and push (DRAFT proposal)

Built since: the MCP adapter, a catalog with grant and install, and scoped bindings (see [mcp.md](mcp.md) and
[config-scopes.md](config-scopes.md)). The text below is the original proposal.

Items marked [Unverified] or "lean" are not decisions. Luca's requirements so far: scheduled input can be **pull** or **push**;
pull needs connectors developed or adopted; push needs an integration hook (webhook) that takes care of **authentication,
scalability, throttling and parallelisation**.

Today a job has fixed input only (`input` in the job file).

## Luca's preference: reuse community connectors and standards, build as little as possible

Candidates, none verified in this repo [Unverified]. Examples Luca gave: a **database connector** (pull) and a **mail subscription** (push).

| Option | Fits | Pros | Cons |
| --- | --- | --- | --- |
| **MCP servers** | Pull and tools: query a database, read a mailbox, call a SaaS | An open standard with many community servers; one adapter in our catalog covers all of them | We must write the policy descriptor per tool (side effect, classification) because a server's own hints are not trusted; third-party server code runs with the credentials we give it, so each needs review and isolation (own container, minimal network and secrets) |
| **CloudEvents** (HTTP binding) as the hook envelope | Push | A standard envelope with ids, source, type and time; the id gives idempotency; many producers and clouds emit it natively | Only an envelope: authentication and throttling are still ours; payload schemas are per type |
| **Redpanda Connect** (or Camel, Airbyte) as a source runtime | Push from systems that cannot call a webhook: mail (IMAP), database change capture, queues | Large catalog of inputs and outputs, configured not coded; can post to our hook as CloudEvents, so the platform needs no source-specific code | One more component to run and secure; license and version terms to check; Airbyte is batch sync oriented and heavy, Camel is JVM. Lean: Redpanda Connect first if the need is real |
| Cloud-native event services | Push on one cloud (for example mail provider push notifications, cloud queues and event buses) | No runtime to operate | Not portable across clouds: this goes against the portability goal, so it would be an adapter per cloud |

Lean (unconfirmed): **MCP adapter for pull**, **CloudEvents on the hook ingress for push**, and a connector runtime only as an
optional sidecar that turns hard-to-reach sources (mail, database changes) into CloudEvents posts. Each connector instance gets
its own config and secrets (next section).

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
| Idempotency | Caller's delivery id header becomes the workflow id (`hook-{tenant}-{jobId}-{hash of deliveryId}`); Temporal rejects duplicates. A redelivery is a 200 with the same run id. | Callers without a delivery id get a body-hash id [lean]. |
| Scalability | Ingress is stateless: authenticate, validate, **start the workflow (durable), return 202** with the run id. No agent work inside the request. Scale instances horizontally; Temporal absorbs bursts as a backlog. | Backlog depth needs a limit and an alarm, or a slow worker hides an outage. |
| Throttling | Token bucket per hook at the ingress, 429 with `Retry-After`. Body size cap (for example 64 KiB). | Per-instance buckets are approximate; an exact global limit needs shared state (Redis or Postgres) [Unverified]. |
| Parallelisation | Per-job cap on concurrent runs. Options: (a) Temporal worker/task-queue limits (coarse, per worker, not per job); (b) a per-job dispatcher workflow that starts runs up to N and queues the rest (exact, more code); (c) reject over the cap with 429 (simplest, pushes retry to the caller). | (b) is the right shape but is new runtime code. Lean: (c) first, (b) when a producer cannot retry. |
| Payload | Decoded against a schema declared in the job file (`push.input`), scalars only like tool arguments. Fields map to run input. The raw body is never kept in audit; ids and amounts only. Text fields reach the model only as `<untrusted_data>`. | Free text from an external system is the prompt injection entry point: the approval and policy gates are the control, not filtering. |
| Governance | A hook is live only while the job is admitted and the admission is current (same staleness rule). Runs started by a hook have no human present, so they are treated like scheduled runs: the manager's per-tool approval waivers apply, nothing else. Hook secrets are a manager action (`jobs/admit`-level), audited. | Whether hook runs should share the schedule waivers or have their own list is a question for Luca. |
| Observability | Metrics per hook: accepted, rejected (auth, replay, size, schema), throttled, duplicates. Rejections are audited without payload. | |

Built ([jobs.md](jobs.md#triggers)): HMAC over timestamp and body, the event id as idempotency key, 429 over the rate or
the concurrency cap, a body size cap, and no approval waivers for hook runs. A hook also takes events as Stripe signs them
(`format: "stripe"`), so a SaaS tool that has its own signature needs no relay. Jobs made in the console can have a
webhook too, with a secret from the tenant's `hookSecrets`.

## Config and secrets for every input and output (Luca's requirement)

Every input (pull connector, push hook) and every output (a connector the agent writes through, a sink) has its own
**config map** (non-secret settings: endpoints, queue names, field mappings, limits) and its own **secrets** (credentials,
signing keys). Proposal, like Kubernetes ConfigMap and Secret but cloud-neutral:

- Config lives in git next to the job (`config: {...}` per input or output). It is part of the definition hash, so a change
  needs a manager to admit again.
- Secrets are never in git. The job names them (`secrets: { apiKey: "tickets/api-key" }`); a **SecretStore port** resolves a name
  when a connector is built or a hook is verified. Adapters: environment or file (local and Compose), AWS Secrets Manager,
  Azure Key Vault, GCP Secret Manager (cloud-native, no Kubernetes needed).
- A secret is resolved in the worker or ingress process, never in workflow code, never passed as workflow input or Temporal
  payload, never logged, and shown to nobody (even managers see names, not values). Rotation = new value under the same name;
  `Redacted` values in Effect so they cannot be printed by accident.
- Policy: a connector may only read secrets listed for it; which names a job may reference is checked at admission (a Cedar
  `jobs/admit` condition on the secret names is possible [Unverified]).
### Installing a plugin: the administrator assesses and grants (Luca)

An MCP server (or any plugin) is not trusted because it is popular. The administrator who installs it does a **security
assessment** and is the **grantor**: nothing runs until they sign off, and the sign-off is recorded.

- The install flow shows what the plugin is and what it asks for: source and version (pinned, with a digest), the tools it
  exposes, the config keys and secret slots it needs, the network it wants to reach, and the data classes its tools touch.
- The administrator completes an assessment checklist (source reviewed or vendor trusted, licence, known advisories, least-privilege
  credentials, network egress allow-list, isolation level) and records a decision with a reason. The record (who, when, what version,
  answers) goes in the audit trail.
- Granting is per plugin version and per tenant. A new version needs a new grant, like an admission going stale. The administrator,
  not the platform, decides the isolation (own container with minimal network and only its own secrets is the default).
- Each tool of the plugin still needs a policy descriptor (side effect, classification, capability) before any agent can use it;
  who writes it is part of the assessment [Unverified: administrator, with a suggested default from the manifest].
- Cons: the assessment is only as good as the administrator's review; the platform can enforce isolation and egress but cannot
  judge the code. A checklist that is too long gets skipped, so keep it short and make the answers auditable.

### Luca's answer on who fills values: plugins declare, an admin binds, managers fill, users inherit or override

- **Plugin = connector package** (an MCP server entry, a hook source, an output). On install it publishes a **manifest** of what
  it needs: config keys (type, default, description) and secret slots (name, purpose). Nothing runs until every required slot is bound.
- **Binding wizard** for the administrator, driven by auto-discovery where possible: from the manifest the wizard lists the slots
  and proposes matches it can find (existing entries in the configured secret store, endpoints already known in the
  tenant, a connection test button). The administrator confirms; nothing is guessed silently.
- **Hierarchical space** for config and secrets: organization, then tenant, then team (or folder), then job. **The levels are chosen per customer when onboarding** (Luca): an enterprise can use the full hierarchy, a less structured customer can use only organization and job. So the level list is data on the customer, not code, and resolution walks whatever levels that customer has. Managers fill values at
  their level. A lower level **inherits** from the one above and may **override** only if its role is granted that right
  (Cedar `config/override`, per key or per secret slot, so a team can set its own queue name but not swap the credential).
- Resolution at run time: the most specific binding wins; the resolved set is part of what a manager approves at admission
  (names and levels, not values), so a changed binding makes the admission stale like a git change does [Unverified: whether a
  value rotation, with the same name, should also go stale; lean: no, only a change of binding does].
- Values are written through the platform (console or API) into the cloud secret store, never stored by the platform itself
  [lean]; reads happen in worker and ingress processes only.
- Cons: a hierarchy needs a clear precedence and an audit view ("why does this job use that value?"); override rights multiply
  the policy surface; discovery differs per cloud, so the wizard needs a per-cloud adapter, and local (env/file) has little to discover.

- Open: versioning; a secret
  that is missing at fire time should fail the run closed with a clear audit step, not retry forever.

## Questions for Luca

1. Build order: pull first (connectors), push first (webhook), or a thin slice of each?
2. Answered (Luca): the administrator who installs a plugin performs a security assessment and is the grantor of the MCP server. See "Installing a plugin" above. Still open: MCP adapter first or hand-written connectors.
3. Answered (Luca, 2026-12-13): push authentication is **HMAC first** (per-hook secret, signature over timestamp + body, 5 minute window, two active secrets for rotation), **CloudEvents as the envelope** (its `id` is the workflow id, so redelivery is idempotent). OIDC client-credentials JWT later for callers in the same organization; mTLS only on a customer's request.
4. Answered (Luca, 2026-12-13): hook runs get **no waivers**; every write in a hook run waits for a human. A separate per-hook, per-tool waiver may come later as its own switch.
5. Answered (see above): plugin manifest, admin binding wizard, hierarchical config for managers, inherit and override by role. Levels are decided per customer at onboarding (full hierarchy for enterprises, organization and job for simpler customers). Still to confirm: whether a SecretStore port with env/file first is acceptable.
