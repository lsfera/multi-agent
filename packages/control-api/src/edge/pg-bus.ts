import { type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Option, Schema } from "effect"
import { randomUUID } from "node:crypto"
import pg from "pg"
import { ALL_TOPICS, type ChangeBus, ChangeHub, type Topic } from "./events"

// Live updates across API instances. A change is said in this process at once and sent to the others with NOTIFY; each
// instance LISTENs on one connection of its own and says what it hears to its own streams. A notification carries a
// tenant and a topic, never data, so one that is lost only costs a re-read: after the connection was gone for a while
// everything is said to have changed. The console's 30 s poll is the net under that.
//
// LISTEN needs a session connection: not through a transaction-mode pooler (PgBouncer). \`DATABASE_URL_LISTEN\` is for that.

const CHANNEL = "changes"

const Payload = Schema.Struct({
  /** Which instance said it, so that it does not hear itself twice. */
  i: Schema.String,
  t: TenantIdSchema,
  k: Schema.Literals(ALL_TOPICS as [Topic, ...Topic[]])
})

export interface PgChangeBusOptions {
  /** A direct connection (not a transaction-mode pooler). */
  listenUrl: string
  /** Runs one statement on the shared pool: how a change is sent. */
  query: (text: string, params: unknown[]) => Promise<unknown>
  /** For tests: the first wait before listening again, in ms. */
  retryMs?: number
}

export class PgChangeBus implements ChangeBus {
  private readonly hub = new ChangeHub()
  readonly instance = randomUUID()
  private client: pg.Client | undefined
  private closed = false
  private attempt = 0
  private connectedBefore = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: PgChangeBusOptions) {}

  subscribe(tenant: TenantId, listener: (t: Topic) => void) {
    return this.hub.subscribe(tenant, listener)
  }

  publish(tenant: TenantId, topic: Topic): void {
    this.hub.publish(tenant, topic)
    this.options
      .query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ i: this.instance, t: tenant, k: topic })])
      .catch(() => {}) // the others re-read at their next poll
  }

  /** Starts listening. Fails if the first connection cannot be made: the API should not start blind. */
  async start(): Promise<void> {
    await this.listen()
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    const c = this.client
    this.client = undefined
    await c?.end().catch(() => {})
  }

  private async listen(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.options.listenUrl,
      application_name: `changes-${this.instance}`
    })
    client.on("notification", (m) => this.heard(m.payload))
    // A lost connection is heard once as an error and once as the end: the first to arrive starts the next try.
    const lost = () => {
      if (this.client !== client) return
      this.client = undefined
      void client.end().catch(() => {})
      this.retry()
    }
    client.on("error", lost)
    client.on("end", lost)
    await client.connect()
    await client.query(`LISTEN ${CHANNEL}`)
    this.client = client
    this.attempt = 0
    // What was said while there was no connection was not heard: everyone re-reads.
    if (this.connectedBefore) this.hub.refreshAll()
    this.connectedBefore = true
  }

  private retry() {
    if (this.closed) return
    const base = this.options.retryMs ?? 500
    const wait = Math.min(30_000, base * 2 ** this.attempt++)
    this.timer = setTimeout(() => {
      this.listen().catch(() => this.retry())
    }, wait)
    this.timer.unref()
  }

  private heard(payload: string | undefined) {
    if (payload === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(payload)
    } catch {
      return
    }
    const said = Schema.decodeUnknownOption(Payload)(raw)
    if (Option.isSome(said) && said.value.i !== this.instance) this.hub.publish(said.value.t, said.value.k)
  }
}
