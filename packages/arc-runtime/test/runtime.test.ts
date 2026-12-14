import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { AgentDeclaration, PolicyRequest, ToolDescriptor } from "../src/index"
import { AgentRegistry, CedarPolicyLive, descriptorHash, Policy, RegistryError } from "../src/index"

const read: ToolDescriptor = {
  name: "tickets.get",
  description: "Read a ticket",
  sideEffect: "read",
  classification: "internal",
  capability: "tickets.read",
  parameters: { ticketId: { type: "string" } },
  summaryFields: ["ticketId"]
}
const write: ToolDescriptor = {
  name: "tickets.close",
  description: "Close a ticket",
  sideEffect: "write",
  classification: "internal",
  capability: "tickets.close",
  parameters: { ticketId: { type: "string" }, credit: { type: "number" } },
  idempotent: true,
  summaryFields: ["ticketId", "credit"],
  amountField: "credit"
}

// A second, unrelated use case: pure declaration, no runtime or policy code.
const ticketAgent: AgentDeclaration = {
  id: "ticket-agent",
  name: "Ticket closer",
  description: "Closes resolved tickets",
  riskTier: "standard",
  tools: [read, write],
  limits: { maxSteps: 5, approvalTimeoutMs: 60_000 }
}
const impls = { "tickets.get": () => Effect.succeed({}), "tickets.close": () => Effect.succeed({}) }

const req = (tool: ToolDescriptor, over: Partial<PolicyRequest> = {}): PolicyRequest => ({
  agent: ticketAgent,
  tool,
  descriptorHash: descriptorHash(tool),
  amount: 0,
  budgetRemainingPct: 100,
  ...over
})

describe("registry standards", () => {
  it("accepts a valid declaration", () => {
    expect(() => new AgentRegistry().register(ticketAgent, impls)).not.toThrow()
  })
  it("rejects a write tool that is not declared idempotent", () => {
    const bad = { ...ticketAgent, id: "x", tools: [read, { ...write, idempotent: false }] }
    expect(() => new AgentRegistry().register(bad, impls)).toThrow(RegistryError)
  })
  it("rejects a tool without an implementation, and an implementation without a descriptor", () => {
    expect(() => new AgentRegistry().register(ticketAgent, { "tickets.get": impls["tickets.get"] })).toThrow(
      /no implementation/
    )
    expect(() => new AgentRegistry().register(ticketAgent, { ...impls, extra: () => Effect.succeed({}) })).toThrow(
      /no descriptor/
    )
  })
  it("rejects an amount the approver would not see", () => {
    const bad = { ...ticketAgent, id: "y", tools: [read, { ...write, summaryFields: ["ticketId"] }] }
    expect(() => new AgentRegistry().register(bad, impls)).toThrow(/amountField/)
  })
  it("rejects an amount or summary field that is not a declared parameter, or an amount that is not a number", () => {
    const noParam = {
      ...ticketAgent,
      id: "p",
      tools: [read, { ...write, parameters: { ticketId: { type: "string" as const } } }]
    }
    expect(() => new AgentRegistry().register(noParam, impls)).toThrow(/not declared in parameters/)
    const wrongType = {
      ...ticketAgent,
      id: "q",
      tools: [read, {
        ...write,
        parameters: { ticketId: { type: "string" as const }, credit: { type: "string" as const } }
      }]
    }
    expect(() => new AgentRegistry().register(wrongType, impls)).toThrow(/must be a number/)
  })
  it("hashes the same whatever the key order, including inside parameters", () => {
    const reordered = {
      ...write,
      parameters: { credit: { type: "number" as const }, ticketId: { type: "string" as const } }
    }
    expect(descriptorHash(reordered)).toBe(descriptorHash(write))
  })
  it("changes the descriptor hash when the descriptor changes", () => {
    expect(descriptorHash(write)).toBe(descriptorHash({ ...write }))
    expect(descriptorHash(write)).not.toBe(descriptorHash({ ...write, classification: "restricted" }))
  })
})

describe("cedar policy driven by descriptors", () => {
  const policy = {
    decide: (r: PolicyRequest) =>
      Effect.runPromise(Policy.pipe(Effect.flatMap((p) => p.decide(r)), Effect.provide(CedarPolicyLive))),
    isAllowed: (r: PolicyRequest, g: boolean) =>
      Effect.runPromise(Policy.pipe(Effect.flatMap((p) => p.isAllowed(r, g)), Effect.provide(CedarPolicyLive)))
  }
  it("builds only from policies that validate against the schema", async () => {
    await Effect.runPromise(Policy.pipe(Effect.asVoid, Effect.provide(CedarPolicyLive)))
  })
  it("allows reads, gates writes behind approval", async () => {
    expect(await policy.decide(req(read))).toBe("allow")
    expect(await policy.decide(req(write, { amount: 20 }))).toBe("require_approval")
  })
  it("denies above the hard cap and when the budget is exhausted", async () => {
    expect(await policy.decide(req(write, { amount: 5000 }))).toBe("deny")
    expect(await policy.decide(req(write, { amount: 20, budgetRemainingPct: 0 }))).toBe("deny")
  })
  it("enforces least privilege from the declared capabilities", async () => {
    const limited = { ...ticketAgent, capabilities: ["tickets.read"] }
    expect(await policy.decide(req(read, { agent: limited }))).toBe("allow")
    expect(await policy.decide(req(write, { agent: limited, amount: 20 }))).toBe("deny")
  })
  it("last-gate check: a write is allowed only with a granted approval", async () => {
    expect(await policy.isAllowed(req(write, { amount: 20 }), false)).toBe(false)
    expect(await policy.isAllowed(req(write, { amount: 20 }), true)).toBe(true)
  })
  it("denies restricted data to low-trust agents whatever else permits it", async () => {
    const restricted = { ...read, name: "tickets.get_restricted", classification: "restricted" as const }
    const lowTrust = { ...ticketAgent, riskTier: "low_trust", tools: [restricted] }
    expect(await policy.decide(req(restricted, { agent: lowTrust }))).toBe("deny")
  })
})

describe("amount handling", () => {
  it("fails a call whose amount is not a finite number instead of treating it as 0", async () => {
    const { core, RecordNone, runtimeLayer } = await import("../src/index")
    const checkPolicy = core.checkPolicy
    const { Layer } = await import("effect")
    const registry = new AgentRegistry().register(ticketAgent, impls)
    const layer = Layer.mergeAll(
      runtimeLayer({ registry, policy: CedarPolicyLive, brain: Layer.empty as never, reporter: Layer.empty as never }),
      RecordNone
    )
    const run = (amount: unknown) => Effect.runPromise(Effect.flip(
      checkPolicy({
        agentId: "ticket-agent",
        tool: "tickets.close",
        args: { ticketId: "t1", credit: amount as number },
        budgetRemainingPct: 100
      }).pipe(Effect.provide(layer))
    ))
    expect((await run("5000"))._tag).toBe("InvalidArgs")
    expect((await run(Number.NaN))._tag).toBe("InvalidArgs")
  })
})

describe("approval signals", () => {
  const sig = (approvalId: string, approved = true) => ({ approvalId, approved, approver: "alice" })
  it("accepts the decision for the request being waited on", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-1", undefined, sig("appr-1"))).toEqual(sig("appr-1"))
  })
  it("ignores a decision for another request, or when nothing is pending", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-2", undefined, sig("appr-1"))).toBeUndefined()
    expect(acceptDecision(undefined, undefined, sig("appr-1"))).toBeUndefined()
  })
  it("keeps the first decision (a duplicate or a flip does not replace it)", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-1", sig("appr-1"), sig("appr-1", false))).toEqual(sig("appr-1"))
  })
})
