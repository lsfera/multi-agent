// What an agent that asks peers may be, and what policy decides about asking one.
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import {
  type AgentDeclaration,
  AgentRegistry,
  Brain,
  CedarPolicyLive,
  core,
  fixedLimits,
  Peers,
  RecordNone,
  reporterLayerFromPromises,
  runtimeLayer,
  type ToolDescriptor
} from "../src/index"

const note: ToolDescriptor = {
  name: "notes.read",
  description: "Reads a note",
  sideEffect: "read",
  classification: "internal",
  capability: "notes.read",
  parameters: {}
}
const agent: AgentDeclaration = {
  id: "orders",
  name: "Orders",
  description: "Orders",
  riskTier: "standard",
  tools: [note],
  peers: ["stock"],
  limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
}

const run = <A, E>(
  program: Effect.Effect<A, E, never>
) => Effect.runPromise(program)

const layer = (
  over: Partial<AgentDeclaration>,
  classification: ToolDescriptor["classification"] = "internal",
  others: AgentDeclaration[] = []
) => {
  const registry = new AgentRegistry()
  for (const declaration of [{ ...agent, ...over }, ...others]) {
    registry.register(
      declaration,
      Object.fromEntries(declaration.tools.map((t) => [t.name, () => Effect.succeed({})]))
    )
  }
  const none = () => Effect.die("not used")
  return Layer.merge(
    RecordNone,
    runtimeLayer({
      tenant: "acme",
      registry,
      policy: CedarPolicyLive,
      limits: fixedLimits(1000),
      brain: Layer.succeed(Brain, { next: none }),
      reporter: reporterLayerFromPromises({
        run: async () => {},
        audit: async () => {},
        approval: async () => {},
        event: async () => {}
      }),
      peers: Layer.succeed(Peers, {
        describe: (id) => id === "stock" ? { classification, capability: "stock.ask", timeoutMs: 1000 } : undefined,
        send: none,
        get: none,
        cancel: none
      })
    })
  )
}

const input = { agentId: "orders", tenant: "acme", requester: "dave", input: {} }
const start = (over: Partial<AgentDeclaration>) =>
  run(core.startRun(input).pipe(Effect.provide(layer(over)), Effect.flip, Effect.option))
const decide = (
  over: Partial<AgentDeclaration>,
  classification?: ToolDescriptor["classification"],
  asked = "stock"
) =>
  run(
    core.authorizeDelegation({
      agentId: "orders",
      tenant: "acme",
      tasks: [{ agent: asked, task: "t", runId: "r.0.1" }],
      step: 0,
      budgetRemainingPct: 100
    }).pipe(Effect.provide(layer(over, classification)))
  )

describe("an agent with peers", () => {
  it("is carried out only with peers this worker has and nothing restricted to tell them", async () => {
    expect((await start({}))._tag).toBe("None")
    expect(await start({ peers: ["elsewhere"] })).toMatchObject({ value: { reason: "unknown peer elsewhere" } })
    expect(await start({ tools: [{ ...note, classification: "restricted" }] }))
      .toMatchObject({ value: { reason: "an agent with peers may hold no restricted tool" } })
  })

  it("holds nothing restricted in its team either", async () => {
    const member = { ...agent, id: "hr", peers: undefined, tools: [{ ...note, classification: "restricted" as const }] }
    const withTeam = layer({ team: ["hr"] }, "internal", [member])
    const refused = await run(core.startRun(input).pipe(Effect.provide(withTeam), Effect.flip, Effect.option))
    expect(refused).toMatchObject({ value: { reason: "an agent with peers may hold no restricted tool" } })
  })

  it("asks one as policy allows, by what the peer is classified", async () => {
    expect(await decide({})).toBe("allow")
    expect(await decide({ riskTier: "low_trust" }, "restricted")).toBe("deny")
  })

  it("asks none it does not name", async () => {
    await expect(decide({}, "internal", "other")).rejects.toThrow()
  })
})
