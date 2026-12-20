// A made-up back office for the revenue examples: overdue invoices with a reminder to send, and sales leads with a
// qualification to write. Invented data, kept in memory. It behaves as a real service must for the platform to write
// to it: a repeated request with the same Idempotency-Key makes no second reminder, the amount is its own and never the
// caller's, and a limit it enforces itself (three reminders an invoice) holds whatever an agent says.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

export const MAX_REMINDERS = 3

interface Invoice {
  invoiceId: string
  customerId: string
  customerName: string
  plan: string
  amount: number
  currency: string
  dueOn: string
  daysOverdue: number
  /** Reminders already sent. */
  reminders: number
}

const INVOICES = (): Invoice[] => [
  {
    invoiceId: "INV-2041",
    customerId: "C-2",
    customerName: "Ben Okafor",
    plan: "team",
    amount: 90,
    currency: "EUR",
    dueOn: "2026-11-15",
    daysOverdue: 35,
    reminders: 0
  },
  {
    invoiceId: "INV-2057",
    customerId: "C-1",
    customerName: "Ada Rossi",
    plan: "enterprise",
    amount: 600,
    currency: "EUR",
    dueOn: "2026-12-01",
    daysOverdue: 19,
    reminders: 1
  },
  {
    invoiceId: "INV-2063",
    customerId: "C-4",
    customerName: "Dana Petrov",
    plan: "team",
    amount: 2400,
    currency: "EUR",
    dueOn: "2026-11-28",
    daysOverdue: 22,
    reminders: 0
  },
  {
    invoiceId: "INV-2070",
    customerId: "C-5",
    customerName: "Eli Navarro",
    plan: "team",
    amount: 180,
    currency: "EUR",
    dueOn: "2026-10-30",
    daysOverdue: 51,
    reminders: MAX_REMINDERS
  }
]

interface Lead {
  leadId: string
  company: string
  contact: string
  employees: number
  country: string
  source: string
  message: string
  existingCustomer: boolean
  qualification?: { score: number; tier: string; nextStep: string }
}

const LEADS = (): Lead[] => [
  {
    leadId: "L-501",
    company: "Northwind Logistics",
    contact: "Ines Duarte",
    employees: 420,
    country: "PT",
    source: "demo request",
    message:
      "We run 30 depots and want one place to see every delivery exception. Budget approved, we decide this quarter.",
    existingCustomer: false
  },
  {
    leadId: "L-502",
    company: "Pixel & Pine",
    contact: "Sam Whitlock",
    employees: 6,
    country: "GB",
    source: "newsletter",
    message: "Just looking around, is there a free plan?",
    existingCustomer: false
  },
  {
    leadId: "L-503",
    company: "Rossi Forniture",
    contact: "Ada Rossi",
    employees: 60,
    country: "IT",
    source: "customer referral",
    message: "We already use the team plan and want to move our other branch onto it.",
    existingCustomer: true
  }
]

const send = (response: ServerResponse, status: number, body: unknown) =>
  void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))

const MAX_BODY_BYTES = 4096
class TooLarge extends Error {}

const read = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let body = ""
    request.setEncoding("utf8")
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

export interface Reminder {
  reminderId: string
  invoiceId: string
  amount: number
  message: string
}

export const backOfficeApi = () => {
  const invoices = new Map(INVOICES().map((i) => [i.invoiceId, i]))
  const leads = new Map(LEADS().map((l) => [l.leadId, l]))
  const reminders = new Map<string, Reminder>()
  // Held from the moment a request with the key arrives, so a second one sent before the first is answered waits for it.
  const byKey = new Map<string, Promise<Answer>>()

  const body = async (request: IncomingMessage): Promise<Record<string, unknown> | Answer> => {
    try {
      const parsed = JSON.parse(await read(request)) as unknown
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : { status: 400, body: { error: "give a JSON object" } }
    } catch (e) {
      return e instanceof TooLarge
        ? { status: 413, body: { error: "the request is too large" } }
        : { status: 400, body: { error: "not JSON" } }
    }
  }
  const isAnswer = (b: Record<string, unknown> | Answer): b is Answer => typeof b.status === "number" && "body" in b

  const sendReminder = async (request: IncomingMessage): Promise<Answer> => {
    const b = await body(request)
    if (isAnswer(b)) return b
    const invoice = typeof b.invoiceId === "string" ? invoices.get(b.invoiceId) : undefined
    const message = typeof b.message === "string" ? b.message.trim() : ""
    if (!invoice) return { status: 404, body: { error: "no such invoice" } }
    if (!message || message.length > 1500) {
      return { status: 400, body: { error: "give a message of up to 1500 characters" } }
    }
    // The amount is the invoice's: a caller that states another is refused, not sent.
    if (b.amount !== invoice.amount) return { status: 422, body: { error: "that is not the amount of this invoice" } }
    if (invoice.reminders >= MAX_REMINDERS) {
      return {
        status: 409,
        body: { error: `${MAX_REMINDERS} reminders were already sent: a person follows this one up` }
      }
    }
    invoice.reminders += 1
    const reminder: Reminder = {
      reminderId: `REM-${5001 + reminders.size}`,
      invoiceId: invoice.invoiceId,
      amount: invoice.amount,
      message
    }
    reminders.set(reminder.reminderId, reminder)
    return { status: 201, body: { ...reminder, remindersSent: invoice.reminders } }
  }

  const qualify = async (request: IncomingMessage, leadId: string): Promise<Answer> => {
    const lead = leads.get(leadId)
    if (!lead) return { status: 404, body: { error: "no such lead" } }
    const b = await body(request)
    if (isAnswer(b)) return b
    const { score, tier, nextStep } = b
    if (!Number.isInteger(score) || (score as number) < 0 || (score as number) > 100) {
      return { status: 400, body: { error: "score is a whole number from 0 to 100" } }
    }
    if (tier !== "hot" && tier !== "warm" && tier !== "cold") {
      return { status: 400, body: { error: "tier is hot, warm or cold" } }
    }
    if (typeof nextStep !== "string" || nextStep.trim() === "" || nextStep.length > 300) {
      return { status: 400, body: { error: "give the next step in up to 300 characters" } }
    }
    lead.qualification = { score: score as number, tier, nextStep: nextStep.trim() }
    return { status: 200, body: { leadId, ...lead.qualification } }
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    const path = url.pathname
    const key = request.headers["idempotency-key"]
    const keyed = (run: () => Promise<Answer>) => {
      if (typeof key !== "string" || key === "") return run()
      const scoped = `${request.method} ${path} ${key}`
      const seen = byKey.get(scoped)
      if (seen) return seen
      const started = run()
      byKey.set(scoped, started)
      return started
    }
    void (async () => {
      let answer: Answer
      if (request.method === "GET" && path === "/billing/overdue") {
        answer = { status: 200, body: { invoices: [...invoices.values()].filter((i) => i.daysOverdue > 0) } }
      } else if (request.method === "POST" && path === "/billing/reminders") {
        answer = await keyed(() => sendReminder(request))
      } else if (request.method === "GET" && path === "/crm/leads") {
        answer = {
          status: 200,
          body: {
            leads: [...leads.values()].map(({ leadId, company, source, qualification }) => ({
              leadId,
              company,
              source,
              qualified: qualification !== undefined
            }))
          }
        }
      } else {
        const one = /^\/crm\/leads\/([A-Za-z0-9-]{1,20})(\/qualification)?$/.exec(path)
        if (request.method === "GET" && one && !one[2]) {
          const lead = leads.get(one[1]!)
          answer = lead ? { status: 200, body: lead } : { status: 404, body: { error: "no such lead" } }
        } else if (request.method === "POST" && one?.[2]) {
          answer = await keyed(() => qualify(request, one[1]!))
        } else answer = { status: 404, body: { error: "not found" } }
      }
      send(response, answer.status, answer.body)
    })()
  })

  return { server, reminders, invoices, leads }
}
