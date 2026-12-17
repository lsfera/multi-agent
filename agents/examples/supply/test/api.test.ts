import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { supplyApi } from "../src/api"

const { orders, server } = supplyApi()
let url = ""
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
})
afterAll(() => void server.close())

const get = async (path: string) => (await fetch(`${url}${path}`)).json()
const order = async (body: unknown, key?: string) => {
  const response = await fetch(`${url}/purchase-orders`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body)
  })
  return { status: response.status, body: await response.json() as { orderId?: string } }
}
const lights = { sku: "BIKE-LIGHT", quantity: 30, amount: 240 }

describe("the demo's supply API", () => {
  it("says what is in stock and what the supplier asks", async () => {
    expect(await get("/stock?sku=BIKE-LIGHT")).toMatchObject({ available: 15 })
    expect(await get("/offers?sku=BIKE-LIGHT")).toMatchObject({ unitPrice: 8, packSize: 10 })
  })

  it("makes one order however often the same request is sent", async () => {
    const [first, again] = await Promise.all([order(lights, "k1"), order(lights, "k1")])
    expect([first.status, again.status].sort()).toEqual([200, 201])
    expect(again.body.orderId).toBe(first.body.orderId)
    expect(orders.size).toBe(1)
  })

  it("refuses another price, a part pack, no key and a body too large", async () => {
    expect((await order({ ...lights, amount: 1 }, "k2")).status).toBe(422)
    expect((await order({ ...lights, quantity: 25, amount: 200 }, "k3")).status).toBe(422)
    expect((await order(lights)).status).toBe(400)
    expect((await order("x".repeat(5000), "k4")).status).toBe(413)
    expect(orders.size).toBe(1)
  })
})
