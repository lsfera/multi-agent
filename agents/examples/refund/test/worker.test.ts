import {
  Brain,
  CedarPolicyLive,
  reporterLayerFromPromises,
  type RunResult,
  runtimeLayer
} from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import { MemoryStore, storeReporter } from "@agent-platform/control-api"
import { Client, Connection } from "@temporalio/client"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { ScriptedRefundBrain } from "../src/brain"
import { demoServices } from "../src/demo-services"
import { buildRegistry } from "../src/domain"
import { address } from "./harness"

describe("worker entrypoint", () => {
  it("fails startup before polling when the services do not build", async () => {
    const broken = runtimeLayer({
      registry: buildRegistry(demoServices()),
      policy: CedarPolicyLive,
      brain: Layer.effect(Brain, Effect.fail("brain config invalid")),
      reporter: reporterLayerFromPromises(storeReporter(new MemoryStore()))
    })
    const exit = await Effect.runPromiseExit(Effect.scoped(runWorker({ layer: broken, taskQueue: "never", address })))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(JSON.stringify(exit)).toContain("WorkerStartFailed")
  })

  // Needs Temporal on TEMPORAL_ADDRESS (CI only), like the scenarios.
  it("runs a refund end to end, then drains and releases everything when interrupted", async () => {
    const taskQueue = `worker-${randomUUID()}`
    const store = new MemoryStore()
    const layer = runtimeLayer({
      registry: buildRegistry(demoServices()),
      policy: CedarPolicyLive,
      brain: ScriptedRefundBrain,
      reporter: reporterLayerFromPromises(storeReporter(store))
    })
    const worker = Effect.runFork(Effect.scoped(runWorker({ layer, taskQueue, address })))
    const connection = await Connection.connect({ address })
    try {
      const client = new Client({ connection })
      const h = await client.workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{ agentId: "refund-agent", tenant: "acme", requester: "dave", input: { orderId: "order-123" } }]
      })
      let pending
      for (let i = 0; i < 100 && !pending; i++) {
        pending = (await Effect.runPromise(store.listApprovals("acme", "pending")))[0]
        if (!pending) await new Promise((r) => setTimeout(r, 100))
      }
      expect(pending).toBeDefined()
      await h.signal("approval", { approvalId: pending!.id, approved: true, approver: "alice" })
      expect(((await h.result()) as RunResult).status).toBe("succeeded")
    } finally {
      await connection.close()
    }
    await Effect.runPromise(Fiber.interrupt(worker)) // returns only after the worker drained and the scope closed
    const exit = await Effect.runPromise(Fiber.await(worker))
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
  }, 60_000)
})
