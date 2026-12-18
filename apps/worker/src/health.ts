import { createServer, type Server } from "node:http"

// What a probe asks of the worker (docs/production-plan.md, Part 3).
//   /livez   the process answers.
//   /readyz  it is polling its queue and the control API has its agents registered: a worker that serves nothing (no
//            agent can be served, or the serving loop is starting again) is alive and not ready.

export class WorkerHealth {
  private polling = false
  private readonly registered = new Map<string, boolean>()

  /** The serving loop begins again with these agents: none is registered yet. */
  expect(agents: ReadonlyArray<string>) {
    this.registered.clear()
    for (const a of agents) this.registered.set(a, false)
  }
  isPolling = (on: boolean) => void (this.polling = on)
  isRegistered = (agent: string, ok: boolean) => void (this.registered.has(agent) && this.registered.set(agent, ok))
  /** Between two rounds of serving: nothing is served. */
  reset() {
    this.polling = false
    this.registered.clear()
  }
  ready() {
    const agents = [...this.registered.values()]
    return this.polling && agents.length > 0 && agents.every(Boolean)
  }
  status() {
    return {
      ready: this.ready(),
      polling: this.polling,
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
