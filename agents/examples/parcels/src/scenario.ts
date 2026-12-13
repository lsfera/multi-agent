import { staticSecrets } from "@agent-platform/arc-config"
import {
  compileSpec,
  decodeSpec,
  LlmBrain,
  ModelGateway,
  type ModelGatewayService,
  type ModelRequest
} from "@agent-platform/arc-llm"
import {
  AgentRegistry,
  type AuditRecord,
  CedarPolicyLive,
  createRuntimeActivities,
  reporterLayerFromPromises,
  type RunResult,
  runtimeLayer,
  workflowsPath
} from "@agent-platform/arc-runtime"
import { TestWorkflowEnvironment } from "@temporalio/testing"
import { Worker } from "@temporalio/worker"
import { Effect, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { parcelsApi } from "./api"
import { integrationCatalog } from "./integration"
import raw from "./parcels.spec.json" with { type: "json" }

// Use case 04, end to end in one process: the parcels API, the integration added through the control API, its MCP
// server, and one agent run through the real workflow and Cedar policy. Only the model is supplied by the caller.
// Temporal is its time-skipping test server, so nothing else has to be running.

const KEY = "parcels-example-key"

export const runParcels = (o: { gateway: ModelGatewayService; model: string; question: string }) =>
  Effect.scoped(Effect.gen(function*() {
    const api = yield* parcelsApi(KEY)
    const catalog = yield* integrationCatalog(api.baseUrl, staticSecrets({ "api-acme-parcels": [KEY] }))
    const decoded = yield* decodeSpec(raw)
    const spec = { ...decoded, model: { ...decoded.model, id: o.model } }
    const { declaration, impls } = yield* compileSpec(spec, catalog)

    const requests: ModelRequest[] = []
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const gateway: ModelGatewayService = {
      complete: (request, credential) => {
        requests.push(request)
        return o.gateway.complete(request, credential).pipe(Effect.tap((r) =>
          Effect.sync(() => {
            if (!r.call) return
            const { note_to_self: _, ...args } = r.call.input
            calls.push({ tool: r.call.name, args })
          })
        ))
      }
    }
    const audit: AuditRecord[] = []
    const services = runtimeLayer({
      registry: new AgentRegistry().register(declaration, impls),
      policy: CedarPolicyLive,
      brain: LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, gateway))),
      reporter: reporterLayerFromPromises({
        run: async () => undefined,
        audit: async (e: AuditRecord) => {
          audit.push(e)
        },
        approval: async () => undefined
      })
    })
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => createRuntimeActivities(services)),
      (r) => Effect.promise(() => r.dispose())
    )
    yield* Effect.promise(() => runtime.ready)
    const temporal = yield* Effect.acquireRelease(
      Effect.promise(() => TestWorkflowEnvironment.createTimeSkipping()),
      (e) => Effect.promise(() => e.teardown())
    )
    const taskQueue = `parcels-${randomUUID()}`
    const result = yield* Effect.promise(async () => {
      const worker = await Worker.create({
        connection: temporal.nativeConnection,
        taskQueue,
        workflowsPath,
        activities: runtime.activities
      })
      return worker.runUntil(async () => {
        const handle = await temporal.client.workflow.start("agentRun", {
          taskQueue,
          workflowId: `run-${randomUUID()}`,
          args: [{ agentId: spec.id, tenant: "acme", requester: "dave", input: { question: o.question } }]
        })
        return await handle.result() as RunResult
      })
    })
    return { result, calls, requests, audit, received: api.received, key: KEY }
  }))

export const QUESTION = "Which lost parcels are going to Rome? Give their ids and their total declared value in euros."
