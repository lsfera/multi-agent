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
import { afterAll, beforeAll, describe, expect, it } from "vitest"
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

/** An agent that asks a person, and nothing else. */
const asks = {
  agentId: "asking-agent",
  brain: Layer.succeed(Brain, { next: () => Effect.succeed({ type: "ask", message: "Which order?" }) })
}

async function withRun<T>(
  overrides: Partial<Faults>,
  body: (t: {
    mocks: ReturnType<typeof createMocks>
    start: () => Promise<
      { workflowId: string; result(): Promise<unknown>; signal(name: string, arg: unknown): Promise<void> }
    >
    waitUntilWaiting: () => Promise<void>
  }) => Promise<T>,
  agent?: typeof asks
): Promise<T> {
  const mocks = createMocks(env.client, { ...defaultFaults(), approval: "never", ...overrides })
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    tenant: "acme",
    registry: buildRegistry(mocks.services)
      .register({ ...refundAgent, id: asks.agentId, conversation: true }, refundTools(mocks.services)),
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
      start: () => env.client.workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{
          agentId: agent?.agentId ?? refundAgent.id,
          tenant: "acme",
          requester: "dave",
          input: { orderId: "order-123" }
        }]
      }),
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
      const before = await env.currentTimeMs()
      expect(((await (await t.start()).result()) as RunResult).status).toBe("denied")
      expect(t.mocks.state.refunds.size).toBe(0)
      expect((await env.currentTimeMs()) - before).toBeGreaterThan(120_000)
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

  it("costs a run that starts then some seconds: it is reported when the API is back", async () => {
    await withRun({ reportsLost: 6 }, async (t) => {
      const h = await t.start()
      // It got as far as asking a person, whom nobody plays here.
      expect(((await h.result()) as RunResult).status).toBe("approval_timeout")
      expect(t.mocks.state.runs[0]).toMatchObject({ runId: h.workflowId, status: "running" })
    })
  }, 60_000)
})

describe("approval windows on virtual time", () => {
  it("nobody answers for the whole hour: the run times out and nothing is refunded", async () => {
    await withRun({}, async (t) => {
      const before = await env.currentTimeMs()
      const h = await t.start()
      const r = (await h.result()) as RunResult // blocks on the timer; the test server skips ahead
      expect(r.status).toBe("approval_timeout")
      expect(t.mocks.state.refunds.size).toBe(0)
      expect((await env.currentTimeMs()) - before).toBeGreaterThanOrEqual(HOUR)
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
