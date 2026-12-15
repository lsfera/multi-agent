import {
  type Brain,
  createRuntimeActivities,
  fixedLimits,
  type Notifier,
  type Policy,
  type Reporter,
  type RunResult,
  runtimeLayer,
  workflowsPath
} from "@agent-platform/arc-runtime"
import { startTemporal } from "@agent-platform/testing"
import { Client, Connection } from "@temporalio/client"
import { NativeConnection, Worker } from "@temporalio/worker"
import type { Layer } from "effect"
import { randomUUID } from "node:crypto"
import { afterAll } from "vitest"
import { buildRegistry, type RefundServices } from "../src/domain"

// A Temporal server of its own for each test file that imports this.
const temporal = await startTemporal()
afterAll(() => temporal.stop())
export const address = temporal.address

export interface Wiring {
  services: RefundServices
  brain: Layer.Layer<Brain, unknown>
  policy: Layer.Layer<Policy, unknown>
  notifier?: Layer.Layer<Notifier>
  reporter: Layer.Layer<Reporter>
}

/** Starts a worker for the generic runtime wired to a use case's services. Returns helpers and a cleanup. */
export async function startRuntime(makeWiring: (client: Client) => Wiring) {
  const connection = await Connection.connect({ address })
  const client = new Client({ connection })
  const wiring = makeWiring(client)
  const nc = await NativeConnection.connect({ address })
  const taskQueue = `runtime-${randomUUID()}`
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    tenant: "acme",
    registry: buildRegistry(wiring.services),
    policy: wiring.policy,
    limits: fixedLimits(1000),
    brain: wiring.brain,
    reporter: wiring.reporter,
    notifier: wiring.notifier
  }))
  await ready
  const startWorker = async () => {
    const worker = await Worker.create({ connection: nc, taskQueue, workflowsPath, activities })
    const running = worker.run()
    return {
      stop: async () => {
        worker.shutdown()
        await running
      }
    }
  }
  let w = await startWorker()
  const start = (input: Partial<{ requester: string; approvalTimeoutMs: number; approvalWaivers: string[] }> = {}) =>
    client.workflow.start("agentRun", {
      taskQueue,
      workflowId: `run-${randomUUID()}`,
      args: [{ agentId: "refund-agent", tenant: "acme", requester: "dave", input: { orderId: "order-123" }, ...input }]
    })
  return {
    client,
    start,
    wiring,
    restartWorker: async () => {
      await w.stop()
      w = await startWorker()
    },
    close: async () => {
      await w.stop().catch(() => undefined)
      await dispose()
      await nc.close()
      await connection.close()
    }
  }
}
export const result = (h: { result(): Promise<unknown> }) => h.result() as Promise<RunResult>
