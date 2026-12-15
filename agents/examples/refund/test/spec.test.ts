// Use case 01 expressed as a spec: the same declaration, and the same flow when a model drives it. No Temporal needed.
import {
  compileSpec,
  decodeSpec,
  LlmBrain,
  ModelGateway,
  scriptedGateway,
  toolCall,
  type ToolCatalog
} from "@agent-platform/arc-llm"
import {
  AgentRegistry,
  Brain,
  CedarPolicyLive,
  core,
  fixedLimits,
  Limits,
  Policy,
  Recorder,
  RecordNone,
  Registry,
  ServedTenant
} from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { refundAgent } from "../src/declaration"
import { demoServices } from "../src/demo-services"
import { refundTools } from "../src/domain"
import raw from "../src/refund.spec.json" with { type: "json" }

const impls = refundTools(demoServices())
const catalog: ToolCatalog = Object.fromEntries(
  refundAgent.tools.map((d) => [d.name, { descriptor: d, impl: impls[d.name]! }])
)

describe("use case 01 as a spec", () => {
  it("compiles to exactly the hand-written declaration", async () => {
    const spec = await Effect.runPromise(decodeSpec(raw))
    const { declaration } = await Effect.runPromise(compileSpec(spec, catalog))
    const { specHash, ...rest } = declaration
    // The only difference: a model-driven agent gets repairs by default, the hand-written (scripted) one does not.
    expect(rest).toEqual({ ...refundAgent, limits: { ...refundAgent.limits, maxRepairs: 2 } })
    expect(specHash).toMatch(/^sha256:/)
  })

  it("a model driving the spec follows the same flow: read, refund (needs approval), finish", async () => {
    const spec = await Effect.runPromise(decodeSpec(raw))
    const { declaration, impls: compiled } = await Effect.runPromise(compileSpec(spec, catalog))
    // A stand-in model that reads the recorded tool results from the prompt, as a real one would.
    const model = scriptedGateway((req) => {
      const results = req.user.match(/kind="tool_result"/g)?.length ?? 0
      if (results === 0) return toolCall("orders__get", { orderId: "order-123" })
      if (results === 1) {
        return toolCall("payments__refund", { orderId: "order-123", amount: 120, reason: "damaged item" })
      }
      return toolCall("finish_run", { refundId: "rf_1" })
    })
    const layer = Layer.mergeAll(
      Layer.succeed(Registry, new AgentRegistry().register(declaration, compiled)),
      CedarPolicyLive,
      fixedLimits(1000),
      Layer.succeed(ServedTenant, { id: "acme" }),
      RecordNone,
      LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, model)))
    )
    const run = <A, E>(p: Effect.Effect<A, E, Registry | Policy | Limits | ServedTenant | Brain | Recorder>) =>
      Effect.runPromise(p.pipe(Effect.provide(layer)))
    const read = await run(
      core.nextStep({ agentId: "refund-agent", input: { orderId: "order-123" }, step: 0, history: [] })
    )
    expect(read).toMatchObject({ type: "tool", tool: "orders.get" })
    const history = [{
      tool: "orders.get",
      args: { orderId: "order-123" },
      result: { orderId: "order-123", amount: 120, currency: "EUR" }
    }]
    const refund = await run(
      core.nextStep({ agentId: "refund-agent", input: { orderId: "order-123" }, step: 1, history })
    )
    expect(refund).toMatchObject({ type: "tool", tool: "payments.refund", args: { amount: 120 } })
    expect(
      await run(
        core.checkPolicy({
          tenant: "acme",
          agentId: "refund-agent",
          tool: "payments.refund",
          args: (refund as { args: Record<string, string | number> }).args,
          budgetRemainingPct: 100
        })
      )
    ).toBe("require_approval")
  })
})
