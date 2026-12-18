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

/** A message to itself, to find out at start that what is said on the channel is heard. */
const Probe = Schema.Struct({ probe: Schema.String })

/** One instance telling the others that it kept events to deliver. */
const Nudge = Schema.Struct({ i: Schema.String, w: Schema.Literal(true) })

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
  /** For tests: how long nudges are gathered into one message, in ms. */
  nudgeMs?: number
  /** For tests: how long the first probe is waited for, in ms. */
  probeMs?: number
  /** For tests: how often the listening connection is asked if it is alive, in ms. */
  heartbeatMs?: number
  /** Something that does not stop the bus but a person should know (it is logged at the edge). */
  onProblem?: (what: string, cause?: unknown) => void
}

export class PgChangeBus implements ChangeBus {
  private readonly hub = new ChangeHub()
  readonly instance = randomUUID()
  private client: pg.Client | undefined
  private closed = false
  private attempt = 0
  private connectedBefore = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private beat: ReturnType<typeof setInterval> | undefined
  private probed: (() => void) | undefined
  private nudged: ReturnType<typeof setTimeout> | undefined
  private nudgeListener: (() => void) | undefined

  constructor(private readonly options: PgChangeBusOptions) {}

  subscribe(tenant: TenantId, listener: (t: Topic) => void) {
    return this.hub.subscribe(tenant, listener)
  }

  publish(tenant: TenantId, topic: Topic): void {
    this.hub.publish(tenant, topic)
    this.options
      .query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ i: this.instance, t: tenant, k: topic })])
      .catch((cause) =>
        this.options.onProblem?.("a change could not be sent: the other instances re-read at their next poll", cause)
      )
  }

  /**
   * Tells the other instances to look for events. A burst of writes is one message: the first starts a short wait, and
   * what comes in it goes with it. A lost message costs the others a wait for their own timer, never an event.
   */
  nudge(): void {
    if (this.nudged || this.closed) return
    this.nudged = setTimeout(() => {
      this.nudged = undefined
      this.options
        .query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ i: this.instance, w: true })])
        .catch((cause) =>
          this.options.onProblem?.("a nudge could not be sent: the other instances look at their next timer", cause)
        )
    }, this.options.nudgeMs ?? 25)
    this.nudged.unref()
  }

  onNudge(listener: () => void): void {
    this.nudgeListener = listener
  }

  /**
   * Starts listening. Fails if the first connection cannot be made: the API should not start blind. Then asks the
   * channel to carry a message back: a connection that listens but hears nothing (a transaction-mode pooler, a wrong
   * database) is said so, since nothing else would.
   */
  async start(): Promise<void> {
    await this.listen()
    const heard = new Promise<boolean>((resolve) => {
      this.probed = () => resolve(true)
      setTimeout(() => resolve(false), this.options.probeMs ?? 3_000).unref()
    })
    await this.options.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ probe: this.instance })]).catch(
      (cause) => this.options.onProblem?.("the start-up message could not be sent", cause)
    )
    if (!(await heard)) {
      this.options.onProblem?.(
        "live updates from other instances will not arrive: this connection listens but heard its own message. Is DATABASE_URL_LISTEN a direct connection to the database that DATABASE_URL names?"
      )
    }
    this.probed = undefined
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    if (this.nudged) clearTimeout(this.nudged)
    if (this.beat) clearInterval(this.beat)
    const c = this.client
    this.client = undefined
    await c?.end().catch(() => {})
  }

  private async listen(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.options.listenUrl,
      application_name: `changes-${this.instance}`,
      keepAlive: true,
      connectionTimeoutMillis: 5_000
    })
    client.on("notification", (m) => this.heard(m.payload))
    // A lost connection is heard once as an error and once as the end: the first to arrive starts the next try.
    const lost = () => {
      if (this.client !== client) return
      this.client = undefined
      if (this.beat) clearInterval(this.beat)
      void client.end().catch(() => {})
      this.retry()
    }
    client.on("error", lost)
    client.on("end", lost)
    try {
      await client.connect()
      await client.query(`LISTEN ${CHANNEL}`)
    } catch (e) {
      await client.end().catch(() => {}) // no connection is left behind by a try that failed
      throw e
    }
    if (this.closed) {
      await client.end().catch(() => {})
      return
    }
    this.client = client
    this.attempt = 0
    // A connection that went quiet without saying so (a dropped route, a failover) is found by asking it.
    if (this.beat) clearInterval(this.beat)
    this.beat = setInterval(() => {
      const asked = Promise.race([
        client.query("SELECT 1"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("no answer")), 5_000).unref())
      ])
      asked.catch(lost)
    }, this.options.heartbeatMs ?? 30_000)
    this.beat.unref()
    // What was said while there was no connection was not heard: everyone re-reads.
    if (this.connectedBefore) this.hub.refreshAll()
    this.connectedBefore = true
  }

  private retry() {
    if (this.closed) return
    const base = this.options.retryMs ?? 500
    const wait = Math.min(30_000, base * 2 ** this.attempt++)
    this.timer = setTimeout(() => {
      if (!this.closed) this.listen().catch(() => this.retry())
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
    const probe = Schema.decodeUnknownOption(Probe)(raw)
    if (Option.isSome(probe)) {
      if (probe.value.probe === this.instance) this.probed?.()
      return
    }
    const nudge = Schema.decodeUnknownOption(Nudge)(raw)
    if (Option.isSome(nudge)) {
      if (nudge.value.i !== this.instance) this.nudgeListener?.()
      return
    }
    const said = Schema.decodeUnknownOption(Payload)(raw)
    if (Option.isSome(said) && said.value.i !== this.instance) this.hub.publish(said.value.t, said.value.k)
  }
}
