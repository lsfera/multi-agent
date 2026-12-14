// A made-up travel service for the demo: invented events, flights and invoices, kept in memory. It behaves as a real
// one must for the platform to write to it: a repeated request with the same Idempotency-Key makes no second invoice,
// and the price charged is its own, never the caller's.
import { readFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

const EVENTS = [
  { id: "EV-101", city: "Melbourne", name: "Laneway Comedy Gala", starts: "2027-04-09", ends: "2027-04-11" },
  { id: "EV-102", city: "Melbourne", name: "Yarra Jazz Week", starts: "2027-04-19", ends: "2027-04-25" },
  { id: "EV-103", city: "Melbourne", name: "Winter Lantern Nights", starts: "2027-07-02", ends: "2027-07-04" },
  { id: "EV-201", city: "Sydney", name: "Harbour Lights Festival", starts: "2027-05-21", ends: "2027-05-29" },
  { id: "EV-301", city: "Auckland", name: "Southern Food Fair", starts: "2027-03-12", ends: "2027-03-14" },
  { id: "EV-401", city: "Brisbane", name: "River Film Days", starts: "2027-04-02", ends: "2027-04-05" }
]

// Three choices for any route and day. The last is above what the platform's policy ever lets an agent spend.
const FARES = [
  { n: 1, airline: "Kestrel Air", departs: "07:10", cabin: "economy", base: 189 },
  { n: 2, airline: "Blue Gum Airways", departs: "12:40", cabin: "economy", base: 254 },
  { n: 3, airline: "Aster", departs: "17:05", cabin: "business", base: 1450 }
]

const CITY = /^[A-Za-z][A-Za-z .'-]{1,40}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

const slug = (city: string) => city.trim().toLowerCase().replace(/[^a-z]+/g, "_")
const proper = (s: string) => s.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")

/** A route's own part of the price, so routes differ and a price is the same every time it is asked. */
const extra = (route: string) => [...route].reduce((n, c) => (n + c.charCodeAt(0)) % 97, 0)

const flight = (from: string, to: string, date: string, n: number) => {
  const fare = FARES.find((f) => f.n === n)
  if (!fare) return undefined
  return {
    id: `FL-${from}-${to}-${date}-${n}`,
    airline: fare.airline,
    cabin: fare.cabin,
    from: proper(from),
    to: proper(to),
    date,
    departs: fare.departs,
    price: fare.base + extra(`${from}>${to}`),
    currency: "AUD"
  }
}

const flightById = (id: string) => {
  const found = /^FL-([a-z_]+)-([a-z_]+)-(\d{4}-\d{2}-\d{2})-(\d)$/.exec(id)
  const [, from, to, date, n] = found ?? []
  return from && to && date && n ? flight(from, to, date, Number(n)) : undefined
}

export interface Invoice {
  invoiceId: string
  flightId: string
  travellerName: string
  amount: number
  currency: string
  url: string
}

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "\"": "&quot;",
  "'": "&#39;"
}
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c)

const send = (response: ServerResponse, status: number, body: unknown) =>
  void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))

const MAX_BODY_BYTES = 4096
class TooLarge extends Error {}

/** The request's body as text. One over the limit is refused, and the rest of it is read and thrown away. */
const read = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let body = ""
    request.setEncoding("utf8") // a character split across two chunks stays whole
    const onData = (d: string) => {
      body += d
      if (Buffer.byteLength(body) <= MAX_BODY_BYTES) return
      request.off("data", onData)
      request.resume()
      reject(new TooLarge())
    }
    request.on("data", onData)
    request.on("end", () => resolve(body))
    request.on("error", reject)
  })

interface Answer {
  status: number
  body: unknown
}

export const travelApi = () => {
  const invoices = new Map<string, Invoice>()
  // Held from the moment a request with the key arrives, so a second one sent before the first is answered waits for
  // it instead of making a second invoice.
  const byKey = new Map<string, Promise<Answer>>()

  const makeInvoice = async (request: IncomingMessage): Promise<Answer> => {
    let body: { flightId?: unknown; amount?: unknown; travellerName?: unknown }
    try {
      body = JSON.parse(await read(request)) as typeof body
    } catch (e) {
      return e instanceof TooLarge
        ? { status: 413, body: { error: "the request is too large" } }
        : { status: 400, body: { error: "not JSON" } }
    }
    const booked = typeof body.flightId === "string" ? flightById(body.flightId) : undefined
    const name = typeof body.travellerName === "string" ? body.travellerName.trim() : ""
    if (!booked) return { status: 404, body: { error: "no such flight" } }
    if (!name || name.length > 100) return { status: 400, body: { error: "give the traveller's name" } }
    // The price is the service's: a caller that states another is refused, not charged.
    if (body.amount !== booked.price) return { status: 422, body: { error: "that is not the price of this flight" } }
    const invoiceId = `INV-${1001 + invoices.size}`
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 8899
    const invoice: Invoice = {
      invoiceId,
      flightId: booked.id,
      travellerName: name,
      amount: booked.price,
      currency: booked.currency,
      url: `http://localhost:${port}/invoices/${invoiceId}`
    }
    invoices.set(invoiceId, invoice)
    return { status: 201, body: invoice }
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    const query = (name: string) => url.searchParams.get(name) ?? ""

    if (request.method === "GET" && url.pathname === "/openapi.json") {
      const document = await readFile(new URL("../openapi.json", import.meta.url), "utf8")
      return void response.writeHead(200, { "content-type": "application/json" }).end(document)
    }
    if (request.method === "GET" && url.pathname === "/events") {
      const city = query("city")
      const month = query("month")
      if (!CITY.test(city)) return send(response, 400, { error: "give a city" })
      return send(response, 200, {
        events: EVENTS.filter((e) =>
          e.city.toLowerCase() === city.trim().toLowerCase() &&
          (month === "" || Number(e.starts.slice(5, 7)) === Number(month))
        )
      })
    }
    if (request.method === "GET" && url.pathname === "/flights") {
      const [from, to, date] = [query("from"), query("to"), query("date")]
      if (!CITY.test(from) || !CITY.test(to) || !DATE.test(date)) {
        return send(response, 400, { error: "give from, to and a date as YYYY-MM-DD" })
      }
      return send(response, 200, { flights: FARES.map((f) => flight(slug(from), slug(to), date, f.n)) })
    }
    if (request.method === "POST" && url.pathname === "/invoices") {
      const key = String(request.headers["idempotency-key"] ?? "")
      if (!key) return send(response, 400, { error: "an Idempotency-Key is required" })
      const before = byKey.get(key)
      if (before) {
        request.resume() // its body is not needed: the first request with this key decides
        const first = await before
        return send(response, first.status === 201 ? 200 : first.status, first.body)
      }
      const making = makeInvoice(request)
      byKey.set(key, making) // before anything is awaited
      const made = await making
      // Only a made invoice keeps its key: a refused request may be corrected and sent again.
      if (made.status !== 201) byKey.delete(key)
      return send(response, made.status, made.body)
    }
    const shown = request.method === "GET" ? /^\/invoices\/(INV-\d+)$/.exec(url.pathname) : null
    if (shown?.[1]) {
      const found = invoices.get(shown[1])
      if (!found) return send(response, 404, { error: "no such invoice" })
      const rows = Object.entries(found).filter(([k]) => k !== "url")
        .map(([k, v]) => `<tr><th>${escape(k)}</th><td>${escape(String(v))}</td></tr>`).join("")
      return void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
        `<!doctype html><title>${escape(found.invoiceId)}</title><h1>Demo invoice (made up)</h1><table>${rows}</table>`
      )
    }
    send(response, 404, { error: "not found" })
  })

  return { server, invoices }
}
