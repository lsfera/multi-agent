import { Effect, Fiber } from "effect"
import { describe, expect, it } from "vitest"
import { MemoryStore, type Run, seedDemo } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import { dispatchOnWake, Wake, withWake } from "../src/edge/wake"

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs a dispatcher in the background, counting its rounds, and stops it after `body`. */
async function dispatching<A>(
  fallback: "30 seconds" | "50 millis",
  body: (h: { wake: Wake; rounds: () => number; failNext: () => void }) => Promise<A>,
  step: (n: number) => Effect.Effect<void, string> = () => Effect.void
) {
  const wake = await Effect.runPromise(Wake.make)
  let rounds = 0
  let fail = false
  const fiber = Effect.runFork(dispatchOnWake(
    wake,
    fallback,
    Effect.suspend(() => {
      rounds += 1
      return fail ? ((fail = false), Effect.fail("boom")) : step(rounds)
    })
  ))
  try {
    return await body({ wake, rounds: () => rounds, failNext: () => void (fail = true) })
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber))
  }
}

describe("the dispatcher", () => {
  it("runs once at start, and again when nudged, without waiting for the timer", async () => {
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      await pause(30)
      expect(rounds()).toBe(1)
      wake.signal()
      await pause(30)
      expect(rounds()).toBe(2)
    })
  })

  it("makes one more round of any number of nudges that came while it was busy", async () => {
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      await pause(30)
      for (let i = 0; i < 10; i++) wake.signal()
      await pause(100)
      expect(rounds()).toBe(2) // at start, and once for all ten
    })
  })

  it("finds work by its timer when nothing nudged it", async () => {
    await dispatching("50 millis", async ({ rounds }) => {
      await pause(180)
      expect(rounds()).toBeGreaterThanOrEqual(3)
    })
  })

  it("goes on after a round fails", async () => {
    await dispatching("30 seconds", async ({ wake, rounds, failNext }) => {
      await pause(30)
      failNext()
      wake.signal()
      await pause(30)
      wake.signal()
      await pause(30)
      expect(rounds()).toBe(3)
    })
  })
})

describe("nudging from the store", () => {
  const run = (over: Partial<Run> = {}): Run => ({
    id: runId("wake-run"),
    tenant: tenantId("acme"),
    agentId: "refund-agent",
    status: "running",
    startedAt: "2026-12-12T10:00:00.000Z",
    requester: "dave",
    summary: {},
    ...over
  })

  it("nudges for a write that took effect, and not for one that did not", async () => {
    const inner = new MemoryStore()
    seedDemo(inner, Date.now())
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      const store = withWake(inner, wake)
      await pause(30)
      const base = rounds()
      expect(await Effect.runPromise(store.insertRunIfAbsent(run()))).toBe(true)
      await pause(30)
      expect(rounds()).toBe(base + 1)
      expect(await Effect.runPromise(store.insertRunIfAbsent(run()))).toBe(false) // already there: no nudge
      await pause(30)
      expect(rounds()).toBe(base + 1)
      const pending = (await Effect.runPromise(store.listApprovals(tenantId("acme"), "pending")))[0]!
      expect(await Effect.runPromise(store.decideApproval({ ...pending, status: "approved", decidedBy: "alice" })))
        .toBe(true)
      await pause(30)
      expect(rounds()).toBe(base + 2)
      expect(
        await Effect.runPromise(store.decideApproval({ ...pending, status: "rejected", decidedBy: "bob" }))
      ).toBe(false) // lost: no nudge
      await pause(30)
      expect(rounds()).toBe(base + 2)
    })
  })
})
