import { request } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { travelApi } from "../src/api"

const { bookings, invoices, server } = travelApi()
let base = ""
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
})
afterAll(() => void server.close())

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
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

  it("makes one invoice when a retry arrives while the first request is still being sent", async () => {
    const { flights: [first] } = await get("/flights?from=Sydney&to=Melbourne&date=2027-04-09")
    const body = JSON.stringify({ flightId: first.id, amount: first.price, travellerName: "Grace" })
    const before = invoices.size
    // The first request sends its headers and part of its body, and the rest only after the retry has been sent.
    const r = request(`${base}/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-both" }
    })
    const slow = new Promise<{ status: number; invoiceId: string }>((resolve, reject) => {
      r.on("response", (response) => {
        let text = ""
        response.on("data", (d) => text += d)
        response.on("end", () => resolve({ status: response.statusCode ?? 0, invoiceId: JSON.parse(text).invoiceId }))
      })
      r.on("error", reject)
    })
    r.write(body.slice(0, 10))
    await pause(100)
    const retry = invoice("k-both", JSON.parse(body))
    await pause(100)
    r.end(body.slice(10))
    const [one, two] = await Promise.all([slow, retry])
    expect(two.status).toBe(200)
    expect((await two.json() as { invoiceId: string }).invoiceId).toBe(one.invoiceId)
    expect(one.status).toBe(201)
    expect(invoices.size).toBe(before + 1)
  })

  it("books a paid flight once per payment, whatever key a repeat comes with", async () => {
    const { flights: [first, second] } = await get("/flights?from=Sydney&to=Melbourne&date=2027-04-11")
    const book = (key: string | undefined, body: unknown) =>
      fetch(`${base}/bookings`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
        body: JSON.stringify(body)
      })
    const body = { flightId: first.id, paymentId: "cs_test_1" }
    expect((await book(undefined, body)).status).toBe(400)
    expect((await book("b0", { ...body, flightId: "FL-NOPE" })).status).toBe(404)
    expect((await book("b0", { ...body, paymentId: "" })).status).toBe(400)
    const made = await book("b1", body)
    expect(made.status).toBe(201)
    const booking = await made.json() as { bookingId: string }
    expect(booking).toMatchObject({ flightId: first.id, paymentId: "cs_test_1", status: "confirmed" })
    expect(await (await book("b1", body)).json()).toEqual(booking)
    // Stripe may send its event again, and a new run has a new key: the payment still books once.
    expect(await (await book("b2", body)).json()).toEqual(booking)
    expect((await book("b3", { ...body, flightId: second.id })).status).toBe(409)
    expect(bookings.size).toBe(1)
  })

  it("answers a body that is too large instead of leaving it waiting", async () => {
    const { flights: [first] } = await get("/flights?from=Sydney&to=Melbourne&date=2027-04-10")
    const body = { flightId: first.id, amount: first.price, travellerName: "x".repeat(5000) }
    expect((await invoice("k-large", body)).status).toBe(413)
    // A refused request does not hold its key.
    expect((await invoice("k-large", { ...body, travellerName: "Grace" })).status).toBe(201)
  })
})
