import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { backOfficeApi, MAX_REMINDERS } from "../src/api"

const api = backOfficeApi()
let base = ""
beforeAll(async () => {
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => api.server.close(() => resolve())))

const post = (path: string, body: unknown, key?: string) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: JSON.stringify(body)
  })
const reminder = (over: Record<string, unknown> = {}) => ({
  invoiceId: "INV-2041",
  amount: 90,
  message: "Hello Ben, invoice INV-2041 for EUR 90 was due on 2026-11-15.",
  ...over
})

describe("the back office's billing", () => {
  it("lists what is overdue, with the reminders already sent", async () => {
    const { invoices } = await (await fetch(`${base}/billing/overdue`)).json() as {
      invoices: Array<Record<string, unknown>>
    }
    expect(invoices.map((i) => i["invoiceId"])).toEqual(["INV-2041", "INV-2057", "INV-2063", "INV-2070"])
    expect(invoices.find((i) => i["invoiceId"] === "INV-2070")?.["reminders"]).toBe(MAX_REMINDERS)
  })

  it("sends a reminder once for one key, however often it is asked", async () => {
    const first = await post("/billing/reminders", reminder(), "run-1:2:sendReminder")
    const again = await post("/billing/reminders", reminder(), "run-1:2:sendReminder")
    expect(first.status).toBe(201)
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual(await first.json())
    expect(api.reminders.size).toBe(1)
    expect(api.invoices.get("INV-2041")?.reminders).toBe(1)
  })

  it("refuses an amount that is not the invoice's, an unknown invoice and an empty message", async () => {
    expect((await post("/billing/reminders", reminder({ invoiceId: "INV-2057", amount: 1 }))).status).toBe(422)
    expect((await post("/billing/reminders", reminder({ invoiceId: "INV-9" }))).status).toBe(404)
    expect((await post("/billing/reminders", reminder({ invoiceId: "INV-2057", amount: 600, message: " " }))).status)
      .toBe(400)
    expect(api.invoices.get("INV-2057")?.reminders).toBe(1) // none of those counted
  })

  it("stops at three reminders an invoice whatever an agent says", async () => {
    const refused = await post("/billing/reminders", reminder({ invoiceId: "INV-2070", amount: 180 }))
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining("a person follows this one up") })
  })
})

describe("the back office's CRM", () => {
  it("shows a lead and records its qualification once, and again with the same words", async () => {
    const lead = await (await fetch(`${base}/crm/leads/L-501`)).json() as Record<string, unknown>
    expect(lead).toMatchObject({ company: "Northwind Logistics", employees: 420, existingCustomer: false })
    const body = { score: 90, tier: "hot", nextStep: "Sales calls within one working day." }
    expect((await post("/crm/leads/L-501/qualification", body, "run-2:3:qualifyLead")).status).toBe(200)
    expect((await post("/crm/leads/L-501/qualification", body, "run-2:3:qualifyLead")).status).toBe(200)
    const list = await (await fetch(`${base}/crm/leads`)).json() as {
      leads: Array<{ leadId: string; qualified: boolean }>
    }
    expect(list.leads.find((l) => l.leadId === "L-501")?.qualified).toBe(true)
    expect(list.leads.find((l) => l.leadId === "L-502")?.qualified).toBe(false)
  })

  it("refuses a score out of range, a tier it does not know and a lead that is not there", async () => {
    const ok = { score: 50, tier: "warm", nextStep: "Send the overview." }
    expect((await post("/crm/leads/L-502/qualification", { ...ok, score: 101 })).status).toBe(400)
    expect((await post("/crm/leads/L-502/qualification", { ...ok, tier: "lukewarm" })).status).toBe(400)
    expect((await post("/crm/leads/L-999/qualification", ok)).status).toBe(404)
    expect((await fetch(`${base}/crm/leads/L-999`)).status).toBe(404)
  })
})
