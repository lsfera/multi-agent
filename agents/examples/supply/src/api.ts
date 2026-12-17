// A made-up warehouse and supplier for the demo, kept in memory. It behaves as a real one must for the platform to
// write to it: a repeated request with the same Idempotency-Key makes no second order, and the price is its own.
import { createServer, type IncomingMessage } from "node:http"

const PRODUCTS = [
  { sku: "BIKE-LIGHT", name: "Bike light", available: 15, supplier: "Lumen Works", unitPrice: 8, packSize: 10 },
  { sku: "BIKE-BELL", name: "Bike bell", available: 120, supplier: "Ding Co", unitPrice: 3, packSize: 25 }
]

export interface PurchaseOrder {
  orderId: string
  sku: string
  quantity: number
  amount: number
  currency: string
}

const MAX_BODY_BYTES = 4096

/** The request's body, or nothing when it is over the limit; the rest of one that is, is read and thrown away. */
const read = (request: IncomingMessage) =>
  new Promise<string | undefined>((resolve, reject) => {
    let body = ""
    let tooLarge = false
    request.setEncoding("utf8")
    request.on("data", (d: string) => {
      if (tooLarge) return
      body += d
      tooLarge = Buffer.byteLength(body) > MAX_BODY_BYTES
    })
    request.on("end", () => resolve(tooLarge ? undefined : body))
    request.on("error", reject)
  })

interface Answer {
  status: number
  body: unknown
}

export const supplyApi = () => {
  const orders = new Map<string, PurchaseOrder>()
  // Held from the moment a request with the key arrives, so a repeat sent before the first is answered waits for it.
  const byKey = new Map<string, Promise<Answer>>()
  const product = (sku: unknown) => PRODUCTS.find((p) => p.sku === sku)

  const makeOrder = async (request: IncomingMessage): Promise<Answer> => {
    const text = await read(request)
    if (text === undefined) return { status: 413, body: { error: "the request is too large" } }
    let body: { sku?: unknown; quantity?: unknown; amount?: unknown }
    try {
      body = JSON.parse(text) as typeof body
    } catch {
      return { status: 400, body: { error: "not JSON" } }
    }
    const found = product(body?.sku)
    if (!found) return { status: 404, body: { error: "no such product" } }
    const { quantity, amount } = body
    if (
      typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0 || quantity % found.packSize !== 0
    ) {
      return { status: 422, body: { error: `order a multiple of ${found.packSize}` } }
    }
    if (amount !== quantity * found.unitPrice) return { status: 422, body: { error: "that is not the price" } }
    const order = { orderId: `PO-${5001 + orders.size}`, sku: found.sku, quantity, amount, currency: "EUR" }
    orders.set(order.orderId, order)
    return { status: 201, body: order }
  }

  const once = async (request: IncomingMessage): Promise<Answer> => {
    const key = String(request.headers["idempotency-key"] ?? "")
    if (!key) return { status: 400, body: { error: "an Idempotency-Key is required" } }
    const before = byKey.get(key)
    if (before) {
      request.resume()
      const first = await before
      return { status: first.status === 201 ? 200 : first.status, body: first.body }
    }
    const making = makeOrder(request)
    byKey.set(key, making)
    // Only a write that was made keeps its key: a refused or broken-off request may be sent again.
    let made: Answer | undefined
    try {
      made = await making
      return made
    } finally {
      if (made?.status !== 201) byKey.delete(key)
    }
  }

  const answer = async (request: IncomingMessage): Promise<Answer> => {
    const url = new URL(request.url ?? "/", "http://localhost")
    if (request.method === "POST" && url.pathname === "/purchase-orders") return once(request)
    if (request.method === "GET" && (url.pathname === "/stock" || url.pathname === "/offers")) {
      const found = product(url.searchParams.get("sku"))
      if (!found) return { status: 404, body: { error: "no such product" } }
      const { available, name, packSize, sku, supplier, unitPrice } = found
      return {
        status: 200,
        body: url.pathname === "/stock"
          ? { sku, name, available }
          : { sku, supplier, unitPrice, packSize, currency: "EUR" }
      }
    }
    return { status: 404, body: { error: "not found" } }
  }

  const server = createServer((request, response) => {
    void answer(request).then(
      ({ body, status }) =>
        void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)),
      () => response.destroy()
    )
  })

  return { server, orders }
}
