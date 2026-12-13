import type { AgentDeclaration } from "@agent-platform/arc-runtime"

// Everything the platform needs to know about this agent. A second use case writes this file, its tools and a brain.
export const refundAgent: AgentDeclaration = {
  id: "refund-agent",
  name: "Refund agent",
  description: "Refunds orders after approval",
  riskTier: "standard",
  tools: [
    {
      name: "orders.get",
      description: "Read an order",
      sideEffect: "read",
      classification: "internal",
      capability: "orders.read",
      parameters: { orderId: { type: "string" } },
      summaryFields: ["orderId"]
    },
    {
      name: "payments.refund",
      description: "Refund an order payment",
      sideEffect: "write",
      classification: "confidential",
      capability: "payments.refund",
      parameters: { orderId: { type: "string" }, amount: { type: "number" }, reason: { type: "string" } },
      idempotent: true,
      summaryFields: ["orderId", "amount", "reason"],
      amountField: "amount"
    }
  ],
  limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
}
