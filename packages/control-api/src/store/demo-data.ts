import type { Effect } from "effect"
import { Effect as E } from "effect"
import type { Unavailable } from "../domain/errors"
import { approvalId, runId, tenantId } from "../domain/ids"
import type { Agent, Approval, AuditEntry, Run, RunEvent } from "../domain/types"
import type { MemoryStore } from "./memory-store"
import type { Store } from "./store"

/** Demo data so the console has something to show in dev. Not used in tests unless asked. */
export function demoData(now: number) {
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
  const lookup = {
    name: "orders.get",
    description: "Read an order",
    sideEffect: "read" as const,
    classification: "internal",
    capability: "orders.read",
    summaryFields: ["orderId"]
  }
  const refund = {
    name: "payments.refund",
    description: "Refund an order payment",
    sideEffect: "write" as const,
    classification: "confidential",
    capability: "payments.refund",
    idempotent: true,
    summaryFields: ["orderId", "amount", "reason"],
    amountField: "amount"
  }
  const agents: Agent[] = [
    {
      id: "refund-agent",
      tenant: tenantId("acme"),
      name: "Refund agent",
      description: "Refunds orders after approval",
      riskTier: "standard",
      capabilities: ["orders.read", "payments.refund"],
      tools: [lookup, refund],
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    },
    {
      id: "triage-agent",
      tenant: tenantId("acme"),
      name: "Ticket triage agent",
      description: "Reads orders to triage tickets",
      riskTier: "low_trust",
      capabilities: ["orders.read"],
      tools: [lookup],
      limits: { maxSteps: 4, approvalTimeoutMs: 3_600_000 }
    }
  ]
  const runs: Run[] = [
    {
      id: runId("run-1"),
      tenant: tenantId("acme"),
      agentId: "refund-agent",
      status: "waiting_approval",
      startedAt: iso(120_000),
      requester: "dave",
      summary: { orderId: "order-123", amount: 120 }
    },
    {
      id: runId("run-2"),
      tenant: tenantId("acme"),
      agentId: "refund-agent",
      status: "succeeded",
      startedAt: iso(3_600_000),
      requester: "erin",
      summary: { orderId: "order-98", amount: 45 }
    }
  ]
  const audit: AuditEntry[] = [
    { runId: "run-1", ts: iso(119_000), step: "policy.read", outcome: "allow" },
    { runId: "run-1", ts: iso(118_000), step: "approval.requested", outcome: "pending" },
    { runId: "run-2", ts: iso(3_599_000), step: "approval.granted", outcome: "approved" },
    { runId: "run-2", ts: iso(3_598_000), step: "payment", outcome: "refunded" }
  ]
  const approvals: Approval[] = [{
    id: approvalId("appr-1"),
    runId: runId("run-1"),
    tenant: tenantId("acme"),
    requester: "dave",
    amount: 120,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund an order payment",
    summary: { orderId: "order-123", amount: 120, reason: "damaged item" },
    askedAt: iso(118_000),
    waitMs: 3_600_000
  }]
  const events = runs.map((r): RunEvent => ({
    id: `${r.id}:input`,
    runId: r.id,
    ts: r.startedAt,
    attempt: 1,
    kind: "input",
    agentId: r.agentId,
    requester: r.requester,
    input: r.summary
  }))
  return { agents, runs, audit, approvals, events }
}

/** The sample data in the memory store, at once (the dev default with SAMPLE_DATA=on). */
export function seedDemo(store: MemoryStore, now: number): void {
  const d = demoData(now)
  store.agents.push(...d.agents)
  for (const r of d.runs) store.runs.set(r.id, r)
  store.audit.push(...d.audit)
  for (const a of d.approvals) store.approvals.set(a.id, a)
  for (const e of d.events) store.events.set(e.id, e)
}

/** The sample data in any store, through its port (a test on a real database). */
export const seedDemoInto = (store: Store, now: number): Effect.Effect<void, Unavailable> =>
  E.gen(function*() {
    const d = demoData(now)
    for (const a of d.agents) yield* store.upsertAgent(a)
    for (const r of d.runs) yield* store.insertRunIfAbsent(r)
    for (const e of d.audit) yield* store.appendAudit(e)
    for (const a of d.approvals) yield* store.insertApprovalIfAbsent(a)
    for (const e of d.events) yield* store.appendRunEvent(e)
  })
