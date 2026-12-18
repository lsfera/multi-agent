import { approvalId, runId, tenantId } from "../domain/ids"
import { MemoryStore } from "./memory-store"

/** Demo data so the console has something to show in dev. Not used in tests unless asked. */
export function seedDemo(store: MemoryStore): void {
  const now = Date.now()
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
  store.agents.push(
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
  )
  store.runs.set(runId("run-1"), {
    id: runId("run-1"),
    tenant: tenantId("acme"),
    agentId: "refund-agent",
    status: "waiting_approval",
    startedAt: iso(120_000),
    requester: "dave",
    summary: { orderId: "order-123", amount: 120 }
  })
  store.runs.set(runId("run-2"), {
    id: runId("run-2"),
    tenant: tenantId("acme"),
    agentId: "refund-agent",
    status: "succeeded",
    startedAt: iso(3_600_000),
    requester: "erin",
    summary: { orderId: "order-98", amount: 45 }
  })
  store.audit.push(
    { runId: "run-1", ts: iso(119_000), step: "policy.read", outcome: "allow" },
    { runId: "run-1", ts: iso(118_000), step: "approval.requested", outcome: "pending" },
    { runId: "run-2", ts: iso(3_599_000), step: "approval.granted", outcome: "approved" },
    { runId: "run-2", ts: iso(3_598_000), step: "payment", outcome: "refunded" }
  )
  store.approvals.set(approvalId("appr-1"), {
    id: approvalId("appr-1"),
    runId: runId("run-1"),
    tenant: tenantId("acme"),
    requester: "dave",
    amount: 120,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund an order payment",
    summary: { orderId: "order-123", amount: 120, reason: "damaged item" }
  })
}
