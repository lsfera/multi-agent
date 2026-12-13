// The connectors the triage agent draws on. Real deployments implement these against the ticket system, CRM and
// knowledge base; the demo and the tests use in-memory stand-ins.
export interface Ticket {
  ticketId: string
  subject: string
  body: string
  customerId: string
  status: string
}
export interface Customer {
  customerId: string
  plan: string
  openTickets: number
}
export interface Article {
  articleId: string
  title: string
}

export interface TriageServices {
  tickets: {
    get(ticketId: string): Promise<Ticket>
    /** Idempotent by key: the same key sets the same routing once. */
    route(
      req: { idempotencyKey: string; ticketId: string; queue: string; priority: string }
    ): Promise<{ ticketId: string; queue: string; priority: string }>
  }
  customers: { get(customerId: string): Promise<Customer> }
  kb: { search(query: string): Promise<Article[]> }
}
