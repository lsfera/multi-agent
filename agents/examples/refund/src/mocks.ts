import type { Client } from "@temporalio/client";
import { createCedarPolicy, type ApprovalNotifier, type AuditRecord, type Brain, type PolicyPort, type Reporter, type RunUpdate } from "@agent-platform/arc-runtime";
import { scriptedRefundBrain } from "./brain";
import type { RefundServices } from "./domain";

// DRAFT mocks with fault injection for the scenario tests. Policy is real Cedar; the approver is a mock human.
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
  const refunds = new Map<string, string>(); // idempotencyKey -> refundId (the payment system's own memory)
  const audit: AuditRecord[] = [];
  const runs: RunUpdate[] = [];

  const services: RefundServices = {
    orders: { get: async (orderId) => ({ orderId, amount: faults.orderAmount, currency: "EUR" }) },
    payments: {
      refund: async ({ idempotencyKey }) => {
        if (faults.paymentsDown) throw new Error("payments API down");
        let refundId = refunds.get(idempotencyKey);
        if (!refundId) { refundId = `rf_${refunds.size + 1}`; refunds.set(idempotencyKey, refundId); }
        if (faults.loseResponseTimes > 0) { faults.loseResponseTimes--; throw new Error("response lost after success"); }
        return { refundId };
      },
    },
  };

  const brain: Brain = {
    next: async (ctx) => {
      if (faults.modelDown) throw new Error("model unavailable");
      if (faults.runawayModel) return { type: "tool", tool: "orders.get", args: { orderId: String(ctx.input.orderId) } };
      return scriptedRefundBrain.next(ctx);
    },
  };

  const cedar = createCedarPolicy();
  const policy: PolicyPort = {
    decide: async (req) => { if (faults.policyDown) throw new Error("policy engine unreachable"); return cedar.decide(req); },
    isAllowed: async (req, granted) => { if (faults.policyDown) throw new Error("policy engine unreachable"); return cedar.isAllowed(req, granted); },
  };

  const reporter: Reporter = {
    run: async (u) => { runs.push(u); },
    audit: async (e) => { audit.push(e); },
    approval: async () => undefined,
  };

  // Mock HITL: "a human" answers according to the scenario and the decision arrives as a signal.
  const notifier: ApprovalNotifier = {
    requested: async ({ runId }) => {
      if (faults.approval === "never") return;
      const delay = faults.approval === "delay" ? faults.approvalDelayMs : 20;
      const approved = faults.approval !== "reject";
      setTimeout(() => {
        client.workflow.getHandle(runId).signal("approval", { approved, approver: "mock-approver" }).catch(() => undefined);
      }, delay);
    },
  };

  return { services, brain, policy, reporter, notifier, state: { refunds, audit, runs } };
}
