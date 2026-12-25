// Long waits without waiting: Temporal's time-skipping test server fast-forwards timers while the workflow is
// blocked, so an hour-long approval window runs in milliseconds. The test server is downloaded by the SDK on first
// use (host temporal.download), so this runs in CI and wherever that host is reachable, and needs no running Temporal.
import {
  Brain,
  createRuntimeActivities,
  fixedLimits,
  reporterLayerFromPromises,
  type RunResult,
  runtimeLayer,
  workflowsPath
} from "@agent-platform/arc-runtime"
import { TestWorkflowEnvironment } from "@temporalio/testing"
import { Worker } from "@temporalio/worker"
import { Effect, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { refundAgent } from "../src/declaration"
import { buildRegistry, refundTools } from "../src/domain"
import { createMocks, defaultFaults, type Faults } from "../src/mocks"

let env: TestWorkflowEnvironment
beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping()
}, 120_000)
afterAll(async () => {
  await env?.teardown()
})

const HOUR = 3_600_000 // the declared approval window of the refund agent

/**
 * How long an ended run took on the test server's clock, by the run's own start and end. Not by reading the clock after
 * `result()`: the client locks the clock only once it has the result, and until then the server may skip to the next
 * timer there is, which is a run's ten-year limit.
 */
async function lasted(h: { readonly workflowId: string }) {
  const { startTime, closeTime } = await env.client.workflow.getHandle(h.workflowId).describe()
  return closeTime!.getTime() - startTime.getTime()
}

/**
 * Until the run has just begun to wait for its next try, which is 2 s of real time away: what is sent now finds it waiting.
 * A run that is stopped just as that wait ends asks for a timer to be cancelled that is over. Temporal takes that. The test
 * server refuses it, never asks the run again and keeps its clock still, so this test and those after it wait for ever.
 */
async function waitsAgain(h: { readonly workflowId: string }) {
  const waits = async () => {
    const { events } = await env.client.workflow.getHandle(h.workflowId).fetchHistory()
    return events!.filter((e) => e.timerStartedEventAttributes).length
  }
  const before = await waits()
  await vi.waitFor(async () => expect(await waits()).toBeGreaterThan(before), { timeout: 20_000, interval: 25 })
}

/** An agent that asks a person, and nothing else. */
const asks = {
  agentId: "asking-agent",
  brain: Layer.succeed(Brain, { next: () => Effect.succeed({ type: "ask", message: "Which order?" }) })
}

/** The refund agent with a version, as a worker that reads specs gives each. */
const VERSIONED = "versioned-agent"

async function withRun<T>(
  overrides: Partial<Faults>,
  body: (t: {
    mocks: ReturnType<typeof createMocks>
    start: (over?: Record<string, unknown>) => Promise<
      { workflowId: string; result(): Promise<unknown>; signal(name: string, arg: unknown): Promise<void> }
    >
    waitUntilWaiting: () => Promise<void>
    /** From now on the worker has another version of every agent. */
    change: () => void
  }) => Promise<T>,
  agent?: typeof asks
): Promise<T> {
  const mocks = createMocks(env.client, { ...defaultFaults(), approval: "never", ...overrides })
  const registry = buildRegistry(mocks.services)
    .register({ ...refundAgent, id: asks.agentId, conversation: true }, refundTools(mocks.services))
    .register({ ...refundAgent, id: VERSIONED, specHash: "sha256:one" }, refundTools(mocks.services))
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    tenant: "acme",
    registry,
    policy: mocks.policy,
    limits: fixedLimits(1000),
    brain: agent?.brain ?? mocks.brain,
    reporter: reporterLayerFromPromises(mocks.reporter)
  }))
  await ready
  const taskQueue = `ts-${randomUUID()}`
  const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities })
  try {
    return await worker.runUntil(body({
      mocks,
      start: (over = {}) => env.client.workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{
          agentId: agent?.agentId ?? refundAgent.id,
          tenant: "acme",
          requester: "dave",
          input: { orderId: "order-123" },
          ...over
        }]
      }),
      change: () => {
        const was = registry.agent.bind(registry)
        registry.agent = (id) => Effect.map(was(id), (a) => ({ ...a, specHash: "sha256:two" }))
      },
      // Real activities take real milliseconds, so wait (in real time) until the run is parked on the approval timer.
      waitUntilWaiting: async () => {
        for (let i = 0; i < 200 && !mocks.state.runs.some((r) => r.status === "waiting_approval"); i++) {
          await new Promise((r) => setTimeout(r, 25))
        }
        expect(mocks.state.runs.some((r) => r.status === "waiting_approval")).toBe(true)
      }
    }))
  } finally {
    await dispose()
  }
}

describe("a control API that is away", () => {
  it("costs a run under way some seconds, not its life", async () => {
    await withRun({ auditsLost: 5, policyLost: 5 }, async (t) => {
      const h = await t.start()
      await env.sleep("1 minute")
      await t.waitUntilWaiting()
      await h.signal("approval", { approvalId: `appr-${h.workflowId}-1`, approved: true, approver: "alice" })
      expect(((await h.result()) as RunResult).status).toBe("succeeded")
      expect(t.mocks.state.refunds.size).toBe(1)
    })
  }, 60_000)

  it("5 policy that never answers is a no (fail closed), after some minutes", async () => {
    await withRun({ policyLost: Infinity }, async (t) => {
      const h = await t.start()
      expect(((await h.result()) as RunResult).status).toBe("denied")
      expect(t.mocks.state.refunds.size).toBe(0)
      expect(await lasted(h)).toBeGreaterThan(120_000)
    })
  }, 60_000)

  it("parks a run, and says why, when what the agent said cannot be recorded for some minutes", async () => {
    await withRun({ wordsLost: Infinity }, async (t) => {
      expect(((await (await t.start()).result()) as RunResult).status).toBe("parked")
      expect(t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("record parked")
      // Nobody was asked what was not written down.
      expect(t.mocks.state.runs.some((r) => r.status === "waiting_input")).toBe(false)
    }, asks)
  }, 60_000)

  it("parks a run, and says why, when a call cannot be recorded for some minutes: it is not made", async () => {
    await withRun({ recordsLost: { kind: "tool_call", times: Infinity } }, async (t) => {
      const h = await t.start()
      expect(((await h.result()) as RunResult).status).toBe("parked")
      expect(await lasted(h)).toBeGreaterThan(100_000)
      expect(t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("record parked")
      expect(t.mocks.state.record.map((e) => e.kind)).not.toContain("tool_result")
    })
  }, 60_000)

  it("costs a run that starts then some seconds: it is reported when the API is back", async () => {
    await withRun({ reportsLost: 6 }, async (t) => {
      const h = await t.start()
      // It got as far as asking a person, whom nobody plays here.
      expect(((await h.result()) as RunResult).status).toBe("approval_timeout")
      expect(t.mocks.state.runs[0]).toMatchObject({ runId: h.workflowId, status: "queued" })
    })
  }, 60_000)
})

describe("a run whose version of the agent no worker has", () => {
  const MINUTE = 60_000
  it("is parked after a minute, when no worker came that has it", async () => {
    await withRun({}, async (t) => {
      const h = await t.start({ release: { id: "sha256:release", agent: "sha256:of-another-worker" } })
      expect(((await h.result()) as RunResult).status).toBe("parked")
      const took = await lasted(h)
      expect(took).toBeGreaterThanOrEqual(MINUTE)
      expect(took).toBeLessThan(1.5 * MINUTE)
      expect(t.mocks.state.refunds.size).toBe(0)
      expect(t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("release parked")
    })
  }, 60_000)
})

describe("a run that is stopped while it looks for a worker with its version", () => {
  const ends = (t: { mocks: ReturnType<typeof createMocks> }) =>
    t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`).slice(-1)

  it("ends as stopped, at once, when it has not begun", async () => {
    await withRun({}, async (t) => {
      const h = await t.start({ release: { id: "sha256:release", agent: "sha256:of-another-worker" } })
      await env.sleep("20 seconds")
      await waitsAgain(h)
      await h.signal("kill", undefined)
      expect(((await h.result()) as RunResult).status).toBe("cancelled")
      expect(await lasted(h)).toBeLessThan(40_000)
      expect(ends(t)).toEqual(["finish cancelled"])
    })
  }, 60_000)

  it("ends as stopped, at once, when its worker went on to another version", async () => {
    let change = () => {}
    await withRun({ whileAsking: async () => change() }, async (t) => {
      change = t.change // it has begun, and has asked its model nothing yet
      const h = await t.start({ agentId: VERSIONED })
      await env.sleep("20 seconds")
      await waitsAgain(h)
      await h.signal("kill", undefined)
      expect(((await h.result()) as RunResult).status).toBe("cancelled")
      expect(ends(t)).toEqual(["definitions_changed cancelled"])
      // Six tries at once, one every 2 s for 20 s, and none once it is stopped.
      const { events } = await env.client.workflow.getHandle(h.workflowId).fetchHistory()
      const tries = events!.filter((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === "nextStep")
      expect(tries.length).toBeGreaterThan(6)
      expect(tries.length).toBeLessThan(25)
    })
  }, 60_000)

  it("leaves a write to a person all the same: a try before may have made it", async () => {
    await withRun({}, async (t) => {
      const h = await t.start({ agentId: VERSIONED })
      await t.waitUntilWaiting()
      t.change()
      await h.signal("approval", { approvalId: `appr-${h.workflowId}-1`, approved: true, approver: "alice" })
      await env.sleep("20 seconds")
      await waitsAgain(h)
      await h.signal("kill", undefined)
      expect(((await h.result()) as RunResult).status).toBe("escalated")
      expect(ends(t)).toEqual(["definitions_changed escalated"])
      expect(t.mocks.state.refunds.size).toBe(0)
    })
  }, 60_000)
})

describe("a run that waits for its turn", () => {
  const MINUTE = 60_000
  it("asks again by itself, less and less often, when nobody tells it that a place is free", async () => {
    await withRun({ turnsRefused: 5 }, async (t) => {
      const h = await t.start()
      // It got as far as asking a person, whom nobody plays here.
      expect(((await h.result()) as RunResult).status).toBe("approval_timeout")
      // 30 s, 1, 2, 4 and 8 minutes before its turn, then the approval's hour
      expect(await lasted(h)).toBeGreaterThanOrEqual(HOUR + 15.5 * MINUTE)
      expect(t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("turn granted after a wait")
    })
  }, 60_000)

  it("asks at once when it is told", async () => {
    await withRun({ turnsRefused: 1 }, async (t) => {
      const before = await env.currentTimeMs()
      const h = await t.start()
      await h.signal("turn", undefined)
      await t.waitUntilWaiting() // for a person, so it has begun
      expect((await env.currentTimeMs()) - before).toBeLessThan(MINUTE / 2)
      await h.signal("kill", undefined)
      await h.result()
    })
  }, 60_000)

  it("asks again at once when the call comes while it is asking", async () => {
    let asked = 0
    const whileAsking = async (runId: string) => {
      // Its second question: the answer is still no, but by the time it has it, a place is free.
      if (++asked === 2) await env.client.workflow.getHandle(runId).signal("turn")
    }
    await withRun({ turnsRefused: 2, whileAsking }, async (t) => {
      const before = await env.currentTimeMs()
      const h = await t.start()
      await h.signal("turn", undefined)
      await t.waitUntilWaiting()
      expect(asked).toBe(3)
      expect((await env.currentTimeMs()) - before).toBeLessThan(MINUTE / 2)
      await h.signal("kill", undefined)
      await h.result()
    })
  }, 60_000)

  it("waits on while the control API is away, for longer than any call is tried", async () => {
    await withRun({ turnsRefused: 1, turnsLost: 30 }, async (t) => {
      expect(((await (await t.start()).result()) as RunResult).status).toBe("approval_timeout")
    })
  }, 60_000)

  it("does not start when its first question is never answered", async () => {
    await withRun({ turnsLost: Infinity }, async (t) => {
      const h = await t.start()
      // The run fails as one whose first report is never taken; the API closes its record when it is back.
      await expect(h.result()).rejects.toThrow()
      expect(await lasted(h)).toBeGreaterThan(2 * MINUTE)
      expect(t.mocks.state.runs.map((r) => r.status)).toEqual(["queued"])
    })
  }, 60_000)

  it("does nothing when it is stopped while it waits", async () => {
    await withRun({ turnsRefused: Infinity }, async (t) => {
      const h = await t.start()
      await env.sleep("10 minutes")
      await h.signal("kill", undefined)
      expect(((await h.result()) as RunResult).status).toBe("cancelled")
      expect(t.mocks.state.runs.map((r) => r.status)).toEqual(["queued", "cancelled"])
      expect(t.mocks.state.audit.map((a) => `${a.step} ${a.outcome}`)).toEqual(["finish cancelled"])
    })
  }, 60_000)
})

describe("approval windows on virtual time", () => {
  it("nobody answers for the whole hour: the run times out and nothing is refunded", async () => {
    await withRun({}, async (t) => {
      const h = await t.start()
      const r = (await h.result()) as RunResult // blocks on the timer; the test server skips ahead
      expect(r.status).toBe("approval_timeout")
      expect(t.mocks.state.refunds.size).toBe(0)
      expect(await lasted(h)).toBeGreaterThanOrEqual(HOUR)
    })
  }, 60_000)

  it("an approval 59 minutes in is still honoured: one refund", async () => {
    await withRun({}, async (t) => {
      const h = await t.start()
      await t.waitUntilWaiting()
      await env.sleep("59 minutes")
      await h.signal("approval", { approvalId: `appr-${h.workflowId}-1`, approved: true, approver: "alice" })
      expect(((await h.result()) as RunResult).status).toBe("succeeded")
      expect(t.mocks.state.refunds.size).toBe(1)
    })
  }, 60_000)

  it("a stale decision for an earlier request does not approve the one being waited on", async () => {
    await withRun({}, async (t) => {
      const h = await t.start()
      await t.waitUntilWaiting()
      await env.sleep("30 minutes")
      await h.signal("approval", { approvalId: `appr-${h.workflowId}-0`, approved: true, approver: "late-duplicate" })
      expect(((await h.result()) as RunResult).status).toBe("approval_timeout")
      expect(t.mocks.state.refunds.size).toBe(0)
    })
  }, 60_000)
})
