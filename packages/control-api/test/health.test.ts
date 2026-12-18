import { staticSecrets } from "@agent-platform/arc-config"
import { startTemporal } from "@agent-platform/testing"
import { afterAll, describe, expect, it } from "vitest"
import { createApp, createHookApp, createTemporalController, demoUsers, DevAuthenticator } from "../src"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// Liveness and readiness against the real Postgres and Temporal: a failure is a real one (a closed pool, a stopped
// server), never a replaced answer.
const temporal = await freshTemporal()
const stopped: Array<() => Promise<unknown>> = []
afterAll(() => Promise.all(stopped.map((stop) => stop())))

const build = async (controller = temporal.controller) => {
  const opened = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({ store: opened.store, auth: devAuth, devAuth, controller, ingestToken: "ingest" })
  return { app, opened, devAuth }
}

describe("liveness and readiness", () => {
  it("answers /livez and, with Postgres and Temporal up, /readyz, with no sign-in", async () => {
    const { app } = await build()
    expect((await app.request("/livez")).status).toBe(200)
    const ready = await app.request("/readyz")
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ ready: true, checks: { store: true, temporal: true, serving: true } })
  })

  it("answers a flood of probes, from the one check it runs at a time", async () => {
    const { app } = await build()
    const answers = await Promise.all(Array.from({ length: 50 }, () => app.request("/readyz")))
    expect(answers.map((r) => r.status)).toEqual(Array(50).fill(200))
  })

  it("is not ready when the database stops answering, and still alive", async () => {
    const { app, opened } = await build()
    await opened.pool.end()
    expect((await app.request("/livez")).status).toBe(200)
    const ready = await app.request("/readyz")
    expect(ready.status).toBe(503)
    expect(await ready.json()).toMatchObject({ ready: false, checks: { store: false, temporal: true } })
  })

  it("is not ready when Temporal stops answering", async () => {
    const server = await startTemporal()
    const controller = await createTemporalController(server.address)
    const { app } = await build(controller)
    expect((await app.request("/readyz")).status).toBe(200)
    await server.stop()
    await new Promise((r) => setTimeout(r, 1_100)) // an answer is kept for a second
    const ready = await app.request("/readyz")
    expect(ready.status).toBe(503)
    expect(await ready.json()).toMatchObject({ ready: false, checks: { store: true, temporal: false } })
  }, 60_000)

  it("serves the same probes on the hook port", async () => {
    const { app, opened } = await build()
    const hooks = createHookApp({
      jobs: [],
      store: opened.store,
      controller: temporal.controller,
      secrets: staticSecrets({}),
      health: app.health
    })
    expect((await hooks.request("/livez")).status).toBe(200)
    expect((await hooks.request("/readyz")).status).toBe(200)
    app.drain()
    expect((await hooks.request("/readyz")).status).toBe(503)
    expect((await hooks.request("/livez")).status).toBe(200)
  })
})

describe("stopping", () => {
  it("stops being ready, ends the live streams and refuses new ones, so the console moves to another instance", async () => {
    const { app, devAuth } = await build()
    const headers = { authorization: `Bearer ${devAuth.issue("alice", Date.now())}` }
    const stream = await app.request("/api/events", { headers })
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready")
    app.drain()
    // The stream ends: a read finishes (done) instead of waiting for the next heartbeat.
    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader.read()).done) return true
      })(),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3_000))
    ])
    expect(ended).toBe(true)
    expect((await app.request("/api/events", { headers })).status).toBe(503)
    expect((await app.request("/readyz")).status).toBe(503)
    expect(await (await app.request("/readyz")).json()).toMatchObject({ checks: { serving: false } })
    expect((await app.request("/livez")).status).toBe(200)
    // The API still answers what is asked while it finishes.
    expect((await app.request("/api/me", { headers })).status).toBe(200)
  })
})
