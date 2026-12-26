import { createServer, type Server } from "node:http"

// What a probe asks of the worker (docs/production-plan.md, Part 3).
//   /livez   the process answers.
//   /readyz  it is polling its queue, Temporal still answers it and the control API has its agents registered: a worker
//            that serves nothing (no agent can be served, or the serving loop is starting again) is alive and not ready.

/** Tries in a row that fail before the worker says so: a registration refused, or Temporal not answering. */
const FAILURES_UNTIL_NOT_READY = 3

export class WorkerHealth {
  private polling = false
  private unanswered = 0
  private unserved = 0
  private readonly registered = new Map<string, boolean>()
  /** Failed tries in a row, per agent: one blip of the control API does not make a worker leave its Service. */
  private readonly failures = new Map<string, number>()

  /** The serving loop begins again with these agents: none is registered yet. */
  expect(agents: ReadonlyArray<string>) {
    this.registered.clear()
    this.failures.clear()
    for (const a of agents) this.registered.set(a, false)
  }
  /** How many sources of tools cannot be served now and are tried again, with the agents that need them left out. */
  leavesOut = (sources: number) => void (this.unserved = sources)
  isPolling = (on: boolean) => void (this.polling = on)
  /** Whether Temporal answered when asked: a worker whose credential has run out goes on polling, and gets nothing. */
  isAnswered = (ok: boolean) => void (this.unanswered = ok ? 0 : this.unanswered + 1)
  private answered = () => this.unanswered < FAILURES_UNTIL_NOT_READY
  isRegistered = (agent: string, ok: boolean) => {
    if (!this.registered.has(agent)) return
    const failed = ok ? 0 : (this.failures.get(agent) ?? 0) + 1
    this.failures.set(agent, failed)
    // Registered once it has been taken; not any more after `FAILURES_UNTIL_NOT_READY` tries in a row that were not.
    if (ok) this.registered.set(agent, true)
    else if (failed >= FAILURES_UNTIL_NOT_READY) this.registered.set(agent, false)
  }
  /** Between two rounds of serving: nothing is served. */
  reset() {
    this.polling = false
    this.unanswered = 0
    this.unserved = 0
    this.registered.clear()
    this.failures.clear()
  }
  /**
   * Whether all is done that only this worker does: it serves what there is to serve, and each agent is registered. The
   * installer of a machine stops it only then (apps/installer, workers.ts). With no agent to serve it is, too.
   */
  settled() {
    return this.polling && this.answered() && this.unserved === 0 && [...this.registered.values()].every(Boolean)
  }
  ready() {
    const agents = [...this.registered.values()]
    return this.polling && this.answered() && agents.length > 0 && agents.every(Boolean)
  }
  status() {
    return {
      ready: this.ready(),
      polling: this.polling,
      temporal: this.answered(),
      settled: this.settled(),
      registered: [...this.registered.values()].filter(Boolean).length,
      agents: this.registered.size
    }
  }
}

/** The probe port. It holds no secret and no tenant data: counts and a yes or no. */
export const serveHealth = (health: WorkerHealth, port: number): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
      }
      if (req.method !== "GET") return send(405, { error: "method not allowed" })
      if (req.url === "/livez") return send(200, { ok: true })
      if (req.url === "/readyz") {
        const status = health.status()
        return send(status.ready ? 200 : 503, status)
      }
      send(404, { error: "not found" })
    })
    server.once("error", reject)
    server.listen(port, () => resolve(server))
  })
