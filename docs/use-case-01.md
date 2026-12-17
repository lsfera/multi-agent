# Use case 01: approval-gated refund agent (DRAFT)

Purpose: validate the platform's core assumptions with the smallest realistic flow. Everything here is an
unconfirmed proposal.

Status: an example is built in [`agents/examples/refund`](../agents/examples/refund), with scenario tests on mocks. The
plan below is kept as written; which of its assumptions hold is what those tests show.

## Flow

1. A request arrives: "refund order 123".
2. The agent reads the order through a read tool (policy: permit).
3. The model proposes a refund (amount, reason). The model only proposes.
4. Policy decides on the write tool. Above the threshold it requires approval.
5. Approval is requested from the **mock approval service** (HITL is mocked, see below).
6. On approval the agent calls the write tool with an idempotency key; on rejection or timeout it aborts.
7. Every decision and step is audited (no payload content).

## Mocks

- **HITL (human in the loop): mocked.** A mock approval service answers each approval request according to
  the scenario: approve, reject, delay then approve, or never answer (timeout). It delivers the decision
  to the run as a signal, the same path a real approval service would use, so the durable wait and resume
  are exercised for real. Real approver identity, signing and UI are out of scope.
- **Payments API: mocked**, with controllable faults (timeout after success, error, duplicate detection by
  idempotency key).
- **Model: mocked** with recorded fixtures for repeatable runs; one scenario uses a real model.
- **Order lookup: mocked.**

## Assumptions validated

1. The gateway asks the policy engine and enforces allow or deny for read and write tools, with no bypass.
2. The durable-step engine (Temporal first) holds the run during the approval wait and survives a crash.
3. The envelope carries identity, run and idempotency keys end to end.
4. A retried write does not refund twice (at-least-once delivery plus an idempotent write).
5. An append-only audit record exists for each decision, without payload content.
6. Egress is closed: the agent reaches nothing except through the gateway (proven on k3d, later).
7. A budget or step limit ends a runaway run, and a kill switch cancels it.
8. The model's output is recorded once in the journal, so a replay does not re-ask the model.

## Acceptance scenarios (fault injection)

| # | Scenario | Expected |
|---|----------|----------|
| 1 | Happy path: approved | one refund, audit trail complete |
| 2 | Approval rejected | no refund, audit shows rejection |
| 3 | Approval never answers | timeout, escalate, abort; no refund on timeout |
| 4 | Policy denies the write tool | no refund, audit shows denial |
| 5 | Policy engine unreachable | deny (fail-closed), run parked or failed, no refund |
| 6 | Worker killed during the approval wait | run resumes after restart and completes once |
| 7 | Worker killed after the payment succeeded but before the step was recorded | step retried, the idempotency key prevents a second refund |
| 8 | Payment API times out after success | retry returns the original result, one refund |
| 9 | Payment API down | bounded retries, then a human queue; no refund |
| 10 | Model unavailable | retry with backoff, then park the run |
| 11 | Runaway loop | budget or step limit ends the run |
| 12 | Kill switch during the wait | run cancelled, no refund |

## Out of scope

Multiple clouds, multi-tenancy, a framework adapter, a web console, the auto-healing loop, real HITL.

## Open

- Does the real payments system honor idempotency keys? If not, scenario 7 needs a reconcile-before-retry step.
- Refund threshold for requiring approval. (The amount cap is now a tenant setting, 1000 unless a tenant admin
  changes it or turns it off; see `policy/baseline.cedar`.)
