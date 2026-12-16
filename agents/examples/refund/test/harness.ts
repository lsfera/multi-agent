import {
  AgentRegistry,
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
import { refundAgent } from "../src/declaration"
import { buildRegistry, type RefundServices, refundTools } from "../src/domain"

// A Temporal server of its own for each test file that imports this.
const temporal = await startTemporal()
afterAll(() => temporal.stop())
export const address = temporal.address

export interface Wiring {
  services: RefundServices
  /** The refund as a write its system cannot tell from a repeat, instead of an idempotent one. */
  atMostOnce?: boolean
  brain: Layer.Layer<Brain, unknown>
  policy: Layer.Layer<Policy, unknown>
  notifier?: Layer.Layer<Notifier>
  reporter: Layer.Layer<Reporter>
}

const onceRegistry = (services: RefundServices) =>
  new AgentRegistry().register({
    ...refundAgent,
    tools: refundAgent.tools.map((t) => {
      if (t.name !== "payments.refund") return t
      const { idempotent: _, ...rest } = t
      return { ...rest, atMostOnce: true }
    })
  }, refundTools(services))

/** Starts a worker for the generic runtime wired to a use case's services. Returns helpers and a cleanup. */
export async function startRuntime(makeWiring: (client: Client) => Wiring) {
  const connection = await Connection.connect({ address })
  const client = new Client({ connection })
  const wiring = makeWiring(client)
  const nc = await NativeConnection.connect({ address })
  const taskQueue = `runtime-${randomUUID()}`
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    tenant: "acme",
    registry: wiring.atMostOnce ? onceRegistry(wiring.services) : buildRegistry(wiring.services),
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
