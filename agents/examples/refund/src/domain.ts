import { AgentRegistry, toolFromPromise, type ToolImpl } from "@agent-platform/arc-runtime"
import { refundAgent } from "./declaration"

// The only domain code: how the two tools talk to the order and payment systems.
export interface Order {
  orderId: string
  amount: number
  currency: string
}

export interface RefundServices {
  orders: { get(orderId: string): Promise<Order> }
  payments: { refund(req: { idempotencyKey: string; orderId: string; amount: number }): Promise<{ refundId: string }> }
}

export function refundTools(s: RefundServices): Record<string, ToolImpl> {
  return {
    "orders.get": toolFromPromise("orders.get", async (args) => ({ ...(await s.orders.get(String(args.orderId))) })),
    "payments.refund": toolFromPromise("payments.refund", async (args, ctx) => ({
      ...(await s.payments.refund({
        idempotencyKey: ctx.idempotencyKey,
        orderId: String(args.orderId),
        amount: Number(args.amount)
      }))
    }))
  }
}

export const buildRegistry = (s: RefundServices) => new AgentRegistry().register(refundAgent, refundTools(s))
