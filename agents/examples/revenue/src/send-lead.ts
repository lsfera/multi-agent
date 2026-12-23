// Plays the CRM: sends the platform a signed "a lead was created" event for one lead of the made-up back office.
//   pnpm --filter @agent-platform/revenue-example send-lead [leadId]
// The platform checks `x-signature-256` (HMAC-SHA256 of `<x-timestamp>.<body>`), the event's type and its fields.
import { createHmac, randomUUID } from "node:crypto"

// The demo's own public development secret; a real CRM holds the one the job's `crm-hook` names.
const secret = process.env["SECRET_CRM_HOOK"] ?? "demo-crm-hook"
const hook = process.env["HOOK_URL"] ?? "http://127.0.0.1:8788/hooks/acme-lead-qualification"
const body = JSON.stringify({
  specversion: "1.0",
  id: randomUUID(),
  source: "https://crm.example.com",
  type: "com.acme.lead.created",
  data: { leadId: process.argv[2] ?? "L-501" }
})
const timestamp = String(Math.floor(Date.now() / 1000))
const response = await fetch(hook, {
  method: "POST",
  headers: {
    "content-type": "application/cloudevents+json",
    "x-timestamp": timestamp,
    "x-signature-256": `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`
  },
  body
})
console.log(response.status, await response.text())
