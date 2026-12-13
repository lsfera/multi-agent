import { type Args, Brain, type StepRecord } from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"

/** Scripted stand-in for a model: look the order up, propose a full refund, finish. A real brain calls a model. */
export const scriptedRefundNext = ({ input, step, history }: { input: Args; step: number; history: StepRecord[] }) => {
  const orderId = String(input.orderId)
  if (step === 0) return { type: "tool", tool: "orders.get", args: { orderId } }
  if (step === 1) {
    return {
      type: "tool",
      tool: "payments.refund",
      args: { orderId, amount: Number(history[0]?.result?.amount), reason: "damaged item" }
    }
  }
  return { type: "finish", output: { refundId: String(history[1]?.result?.refundId) } }
}

export const ScriptedRefundBrain = Layer.succeed(Brain, { next: (ctx) => Effect.sync(() => scriptedRefundNext(ctx)) })
