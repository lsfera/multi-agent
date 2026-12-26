import { describe, expect, it } from "vitest"
import { serveHealth, WorkerHealth } from "../src/health"

describe("what a probe asks of the worker", () => {
  it("is ready only while polling with every agent registered", () => {
    const h = new WorkerHealth()
    expect(h.ready()).toBe(false) // nothing served
    h.expect(["a", "b"])
    h.isPolling(true)
    h.isRegistered("a", true)
    expect(h.ready()).toBe(false) // b not yet
    h.isRegistered("b", true)
    expect(h.ready()).toBe(true)
    h.isPolling(false) // draining
    expect(h.ready()).toBe(false)
  })

  it("does not leave its Service for one refused registration, but does for a few in a row", () => {
    const h = new WorkerHealth()
    h.expect(["a"])
    h.isPolling(true)
    h.isRegistered("a", true)
    h.isRegistered("a", false)
    h.isRegistered("a", false)
    expect(h.ready()).toBe(true)
    h.isRegistered("a", true) // the streak is broken
    h.isRegistered("a", false)
    h.isRegistered("a", false)
    expect(h.ready()).toBe(true)
    h.isRegistered("a", false)
    expect(h.ready()).toBe(false)
    h.isRegistered("a", true)
    expect(h.ready()).toBe(true)
  })

  it("is not ready once Temporal has not answered a few times in a row, though it goes on polling", () => {
    const h = new WorkerHealth()
    h.expect(["a"])
    h.isPolling(true)
    h.isRegistered("a", true)
    for (const ok of [false, false, true, false, false]) h.isAnswered(ok)
    expect(h.ready()).toBe(true) // the streak was broken
    h.isAnswered(false)
    expect(h.status()).toEqual({
      ...{ ready: false, polling: true, temporal: false, settled: false },
      ...{ registered: 1, agents: 1 }
    })
    h.isAnswered(true)
    expect(h.ready()).toBe(true)
  })

  it("starts again with nothing registered between two rounds of serving", () => {
    const h = new WorkerHealth()
    h.expect(["a"])
    h.isPolling(true)
    h.isRegistered("a", true)
    h.reset()
    expect(h.ready()).toBe(false)
    h.expect(["a"])
    h.isPolling(true)
    expect(h.ready()).toBe(false) // registered again first
  })

  it("is settled once it leaves nothing for another try, also when it has no agent", () => {
    const h = new WorkerHealth()
    expect(h.settled()).toBe(false) // not polling yet
    h.expect([])
    h.isPolling(true)
    expect([h.settled(), h.ready()]).toEqual([true, false])
    h.expect(["a"])
    expect(h.settled()).toBe(false)
    h.isRegistered("a", true)
    h.leavesOut(1) // a source without a key: its agents are not among those expected
    expect([h.settled(), h.ready()]).toEqual([false, true])
    h.reset()
    h.expect(["a"])
    h.isPolling(true)
    h.isRegistered("a", true)
    expect(h.settled()).toBe(true)
  })

  it("answers over HTTP, and nothing else", async () => {
    const h = new WorkerHealth()
    const server = await serveHealth(h, 0)
    const port = (server.address() as { port: number }).port
    const get = (path: string, method = "GET") => fetch(`http://127.0.0.1:${port}${path}`, { method })
    try {
      expect((await get("/livez")).status).toBe(200)
      expect((await get("/readyz")).status).toBe(503)
      h.expect(["a"])
      h.isPolling(true)
      h.isRegistered("a", true)
      expect(await (await get("/readyz")).json()).toEqual({
        ready: true,
        polling: true,
        temporal: true,
        settled: true,
        registered: 1,
        agents: 1
      })
      expect((await get("/other")).status).toBe(404)
      expect((await get("/readyz", "POST")).status).toBe(405)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})
