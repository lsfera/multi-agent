import {
  Brain,
  CedarPolicyLive,
  fixedLimits,
  openTemporal,
  type RunResult,
  runtimeLayer
} from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import { storeReporterLayer, tenantId } from "@agent-platform/control-api"
import { relay } from "@agent-platform/testing"
import { Client, Connection } from "@temporalio/client"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { ScriptedRefundBrain } from "../src/brain"
import { demoServices } from "../src/demo-services"
import { buildRegistry } from "../src/domain"
import { address, freshStore } from "./harness"

describe("worker entrypoint", () => {
  it("fails startup before polling when the services do not build", async () => {
    const broken = runtimeLayer({
      tenant: "acme",
      registry: buildRegistry(demoServices()),
      policy: CedarPolicyLive,
      limits: fixedLimits(1000),
      brain: Layer.effect(Brain, Effect.fail("brain config invalid")),
      reporter: storeReporterLayer(await freshStore())
    })
    const exit = await Effect.runPromiseExit(
      Effect.scoped(runWorker({ layer: broken, taskQueue: "never", temporal: openTemporal(address) }))
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(JSON.stringify(exit)).toContain("WorkerStartFailed")
  })

  // Against the harness's Temporal server, like the scenarios.
  it("runs a refund end to end, then drains and releases everything when interrupted", async () => {
    const taskQueue = `worker-${randomUUID()}`
    const store = await freshStore()
    const layer = runtimeLayer({
      tenant: "acme",
      registry: buildRegistry(demoServices()),
      policy: CedarPolicyLive,
      limits: fixedLimits(1000),
      brain: ScriptedRefundBrain,
      reporter: storeReporterLayer(store)
    })
    const worker = Effect.runFork(Effect.scoped(runWorker({ layer, taskQueue, temporal: openTemporal(address) })))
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
        pending = (await Effect.runPromise(store.listApprovals(tenantId("acme"), "pending")))[0]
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

  it("finishes the call under way when Temporal is gone, and then leaves without waiting for it", async () => {
    const taskQueue = `worker-${randomUUID()}`
    const [host, port] = address.split(":") as [string, string]
    const between = await relay(host, Number(port))
    let call: "none" | "under way" | "finished" | "cut off" = "none"
    const layer = runtimeLayer({
      tenant: "acme",
      registry: buildRegistry(demoServices()),
      policy: CedarPolicyLive,
      limits: fixedLimits(1000),
      brain: Layer.succeed(Brain, {
        next: () =>
          Effect.gen(function*() {
            call = "under way"
            yield* Effect.sleep("12 seconds")
            call = "finished"
            return yield* Effect.die("nobody hears it")
          }).pipe(Effect.onInterrupt(() => Effect.sync(() => (call = "cut off"))))
      }),
      reporter: storeReporterLayer(await freshStore())
    })
    const worker = Effect.runFork(Effect.scoped(runWorker({
      layer,
      taskQueue,
      temporal: openTemporal(`127.0.0.1:${between.port}`),
      drainTime: "1 minute"
    })))
    const connection = await Connection.connect({ address })
    try {
      await new Client({ connection }).workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{ agentId: "refund-agent", tenant: "acme", requester: "dave", input: { orderId: "order-123" } }]
      })
      await expect.poll(() => call, { timeout: 20_000 }).toBe("under way")
      between.cut(true)
      const asked = Date.now()
      await Effect.runPromise(Fiber.interrupt(worker))
      expect(call).toBe("finished") // longer than it waits for Temporal alone
      expect(Date.now() - asked).toBeLessThan(30_000)
    } finally {
      await connection.close()
      await between.close()
    }
  }, 60_000)
})
