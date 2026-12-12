import type { Client } from "@temporalio/client";
import type { AuditEntry, Ports } from "./types";
import { createCedarPolicy } from "./cedar-policy";

// DRAFT mocks with fault injection. The policy is real Cedar (cedar-wasm) over the repo's policy/ files.
export interface Faults {
  policyDown: boolean;
  modelDown: boolean;
  runawayModel: boolean;
  paymentsDown: boolean;
  /** Payment succeeds server-side but the response is lost this many times (worker crash or timeout after success). */
  loseResponseTimes: number;
  approval: "approve" | "reject" | "delay" | "never";
  approvalDelayMs: number;
  orderAmount: number;
}

export const defaultFaults = (): Faults => ({
  policyDown: false, modelDown: false, runawayModel: false, paymentsDown: false,
  loseResponseTimes: 0, approval: "approve", approvalDelayMs: 300, orderAmount: 120,
});

export function createMocks(client: Client, faults: Faults) {
  const refunds = new Map<string, string>(); // idempotencyKey -> refundId (the mock payment system's own memory)
  const audit: AuditEntry[] = [];
  let approvalRequests = 0;

  const ports: Ports = {
    orders: { get: async (orderId) => ({ orderId, amount: faults.orderAmount, currency: "EUR" }) },
    model: {
      propose: async ({ amount, step }) => {
        if (faults.modelDown) throw new Error("model unavailable");
        if (faults.runawayModel || step === 0) return { action: "lookup" };
        return { action: "refund", amount, reason: "damaged item" };
      },
    },
    policy: (() => {
      const cedar = createCedarPolicy();
      return {
        decide: async (req: Parameters<Ports["policy"]["decide"]>[0]) => {
          if (faults.policyDown) throw new Error("policy engine unreachable");
          return cedar.decide(req);
        },
      };
    })(),
    payments: {
      refund: async ({ idempotencyKey }) => {
        if (faults.paymentsDown) throw new Error("payments API down");
        let refundId = refunds.get(idempotencyKey);
        if (!refundId) { refundId = `rf_${refunds.size + 1}`; refunds.set(idempotencyKey, refundId); }
        if (faults.loseResponseTimes > 0) { faults.loseResponseTimes--; throw new Error("response lost after success"); }
        return { refundId };
      },
    },
    approvals: {
      request: async ({ workflowId }) => {
        approvalRequests++;
        if (faults.approval === "never") return;
        const delay = faults.approval === "delay" ? faults.approvalDelayMs : 20;
        const approved = faults.approval !== "reject";
        setTimeout(() => {
          client.workflow.getHandle(workflowId)
            .signal("approval", { approved, approver: "mock-approver" })
            .catch(() => undefined);
        }, delay);
      },
    },
    audit: { record: async (e) => { audit.push(e); } },
  };

  return { ports, state: { refunds, audit, get approvalRequests() { return approvalRequests; } } };
}
