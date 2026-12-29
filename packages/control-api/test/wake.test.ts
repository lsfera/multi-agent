import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { type Run } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import { dispatchOnWake, Wake, withWake } from "../src/edge/wake"
import { freshStore } from "./support/store"

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Waits until `ok` holds (up to 3 s), then a moment more to see that nothing else follows. */
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await pause(10)
  expect(ok()).toBe(true)
}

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

/** Longer than the gap between rounds, so a round that was going to follow has had its chance. */
const settle = () => pause(450)

describe("the dispatcher", () => {
  it("runs once at start, and again when nudged, without waiting for the timer", async () => {
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      await until(() => rounds() === 1)
      wake.signal()
      await until(() => rounds() === 2)
    })
  })

  it("makes one more round of any number of nudges that came while it was busy", async () => {
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      await until(() => rounds() === 1)
      for (let i = 0; i < 10; i++) wake.signal()
      await until(() => rounds() === 2)
      await settle()
      expect(rounds()).toBe(2) // at start, and once for all ten
    })
  })

  it("keeps rounds apart, so a burst of writes is not a round each", async () => {
    // On a clock the test moves, so that what a busy machine makes of 20 ms does not count.
    await Effect.runPromise(
      Effect.gen(function*() {
        const wake = yield* Wake.make
        let rounds = 0
        yield* Effect.forkChild(dispatchOnWake(wake, "30 seconds", Effect.sync(() => void rounds++)))
        yield* TestClock.adjust(0)
        expect(rounds).toBe(1) // at start
        for (let i = 0; i < 20; i++) {
          wake.signal()
          yield* TestClock.adjust("20 millis")
        }
        expect(rounds).toBe(3) // 400 ms of writes: at once, and 250 ms later
        yield* TestClock.adjust("100 millis")
        expect(rounds).toBe(4) // and one for what was written after the last
        yield* TestClock.adjust("1 second")
        expect(rounds).toBe(4)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
  })

  it("finds work by its timer when nothing nudged it", async () => {
    await dispatching("50 millis", async ({ rounds }) => {
      await until(() => rounds() >= 3)
    })
  })

  it("goes on after a round fails", async () => {
    await dispatching("30 seconds", async ({ wake, rounds, failNext }) => {
      await until(() => rounds() === 1)
      failNext()
      wake.signal()
      await until(() => rounds() === 2)
      wake.signal()
      await until(() => rounds() === 3)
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
    const { store: inner } = await freshStore({ sample: true })
    await dispatching("30 seconds", async ({ wake, rounds }) => {
      const store = withWake(inner, wake)
      await until(() => rounds() === 1)
      expect(await Effect.runPromise(store.insertRunIfAbsent(run()))).toBe(true)
      await until(() => rounds() === 2)
      expect(await Effect.runPromise(store.insertRunIfAbsent(run()))).toBe(false) // already there: no nudge
      await settle()
      expect(rounds()).toBe(2)
      const pending = (await Effect.runPromise(store.listApprovals(tenantId("acme"), "pending")))[0]!
      expect(await Effect.runPromise(store.decideApproval({ ...pending, status: "approved", decidedBy: "alice" })))
        .toBe(true)
      await until(() => rounds() === 3)
      expect(
        await Effect.runPromise(store.decideApproval({ ...pending, status: "rejected", decidedBy: "bob" }))
      ).toBe(false) // lost: no nudge
      await settle()
      expect(rounds()).toBe(3)
    })
  })

  it("tells the other instances too, when a write nudges", async () => {
    const wake = await Effect.runPromise(Wake.make)
    let told = 0
    wake.relayTo(() => told++)
    const { store: inner } = await freshStore({ sample: 0 })
    const store = withWake(inner, wake)
    const pending = (await Effect.runPromise(store.listApprovals(tenantId("acme"), "pending")))[0]!
    await Effect.runPromise(store.decideApproval({ ...pending, status: "approved", decidedBy: "alice" }))
    expect(told).toBe(1)
    // What another instance told us is not told on again.
    wake.signal()
    expect(told).toBe(1)
  })
})
