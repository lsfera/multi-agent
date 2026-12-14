import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { travelApi } from "../src/api"

const { invoices, server } = travelApi()
let base = ""
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
})
afterAll(() => void server.close())

const get = async (path: string) => (await fetch(`${base}${path}`)).json() as Promise<any>
const invoice = (key: string | undefined, body: unknown) =>
  fetch(`${base}/invoices`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: JSON.stringify(body)
  })

describe("the demo travel API", () => {
  it("finds events and flights", async () => {
    const { events } = await get("/events?city=melbourne&month=4")
    expect(events.map((e: { name: string }) => e.name)).toEqual(["Laneway Comedy Gala", "Yarra Jazz Week"])
    const { flights } = await get("/flights?from=Sydney&to=Melbourne&date=2027-04-08")
    expect(flights).toHaveLength(3)
    expect(flights[0].price).toBeLessThan(1000)
    expect(flights[2].price).toBeGreaterThan(1000)
  })

  it("invoices at its own price, once for each key", async () => {
    const { flights: [first] } = await get("/flights?from=Sydney&to=Melbourne&date=2027-04-08")
    const body = { flightId: first.id, amount: first.price, travellerName: "<b>Ada</b>" }
    expect((await invoice(undefined, body)).status).toBe(400)
    expect((await invoice("k0", { ...body, amount: 1 })).status).toBe(422)
    const made = await (await invoice("k1", body)).json() as { invoiceId: string; url: string }
    const again = await (await invoice("k1", body)).json() as { invoiceId: string }
    expect(again.invoiceId).toBe(made.invoiceId)
    expect(invoices.size).toBe(1)
    const page = await (await fetch(made.url)).text()
    expect(page).toContain("&lt;b&gt;Ada&lt;/b&gt;")
  })
})
