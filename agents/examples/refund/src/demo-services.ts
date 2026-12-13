import type { RefundServices } from "./domain"

/** In-memory stand-ins for the order and payment systems, so the example worker runs without any backend. */
export function demoServices(): RefundServices {
  const refunds = new Map<string, string>() // idempotencyKey -> refundId, like a real payment API
  return {
    orders: { get: async (orderId) => ({ orderId, amount: 120, currency: "EUR" }) },
    payments: {
      refund: async ({ idempotencyKey }) => {
        let refundId = refunds.get(idempotencyKey)
        if (!refundId) {
          refundId = `rf_${refunds.size + 1}`
          refunds.set(idempotencyKey, refundId)
        }
        return { refundId }
      }
    }
  }
}
