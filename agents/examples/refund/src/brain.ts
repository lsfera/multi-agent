import type { Brain, Proposal } from "@agent-platform/arc-runtime";

/** Scripted stand-in for a model: look the order up, propose a full refund, finish. A real brain calls a model. */
export const scriptedRefundBrain: Brain = {
  async next({ input, step, history }): Promise<Proposal> {
    const orderId = String(input.orderId);
    if (step === 0) return { type: "tool", tool: "orders.get", args: { orderId } };
    if (step === 1) {
      return { type: "tool", tool: "payments.refund", args: { orderId, amount: Number(history[0]?.result.amount), reason: "damaged item" } };
    }
    return { type: "finish", output: { refundId: String(history[1]?.result.refundId) } };
  },
};
