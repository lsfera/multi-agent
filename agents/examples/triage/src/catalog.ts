import type { ToolCatalog } from "@agent-platform/arc-llm"
import { toolFromPromise } from "@agent-platform/arc-runtime"
import type { TriageServices } from "./services"

export const QUEUES = ["billing", "technical", "account", "security", "general"] as const
export const PRIORITIES = ["low", "normal", "high", "urgent"] as const

/** The tools a spec can pick from. Descriptors carry the policy-relevant attributes; specs cannot change them. */
export const triageCatalog = (s: TriageServices): ToolCatalog => ({
  "tickets.get": {
    descriptor: {
      name: "tickets.get",
      description: "Read a support ticket: subject, body, customer id and status.",
      sideEffect: "read",
      classification: "internal",
      capability: "tickets.read",
      parameters: { ticketId: { type: "string", description: "Ticket id, for example T-100" } },
      summaryFields: ["ticketId"]
    },
    impl: toolFromPromise("tickets.get", async (args) => ({ ...(await s.tickets.get(String(args.ticketId))) }))
  },
  "customers.get": {
    descriptor: {
      name: "customers.get",
      description: "Read a customer's plan and number of open tickets.",
      sideEffect: "read",
      classification: "confidential",
      capability: "customers.read",
      parameters: { customerId: { type: "string", description: "Customer id taken from the ticket" } },
      summaryFields: ["customerId"]
    },
    impl: toolFromPromise("customers.get", async (args) => ({ ...(await s.customers.get(String(args.customerId))) }))
  },
  "kb.search": {
    descriptor: {
      name: "kb.search",
      description: "Search the knowledge base for articles.",
      sideEffect: "read",
      classification: "public",
      capability: "kb.read",
      parameters: { query: { type: "string", description: "A few keywords" } }
    },
    impl: toolFromPromise("kb.search", async (args) => ({ articles: await s.kb.search(String(args.query)) }))
  },
  "tickets.route": {
    descriptor: {
      name: "tickets.route",
      description: "Set the queue and priority of a ticket. A person approves this before it happens.",
      sideEffect: "write",
      classification: "internal",
      capability: "tickets.route",
      idempotent: true,
      parameters: {
        ticketId: { type: "string", description: "Ticket id" },
        queue: { type: "string", enum: [...QUEUES], description: "Queue that should handle the ticket" },
        priority: { type: "string", enum: [...PRIORITIES], description: "Priority" }
      },
      summaryFields: ["ticketId", "queue", "priority"]
    },
    impl: toolFromPromise("tickets.route", async (args, ctx) => ({
      ...(await s.tickets.route({
        idempotencyKey: ctx.idempotencyKey,
        ticketId: String(args.ticketId),
        queue: String(args.queue),
        priority: String(args.priority)
      }))
    }))
  }
})
