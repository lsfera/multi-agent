import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { AgentDeclaration, PolicyRequest, ToolDescriptor } from "../src/index"
import { AgentRegistry, CedarPolicyLive, descriptorHash, fixedLimits, Policy, RegistryError } from "../src/index"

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
  riskTier: "standard" as const,
  tools: [read, write],
  limits: { maxSteps: 5, approvalTimeoutMs: 60_000 }
}
const impls = { "tickets.get": () => Effect.succeed({}), "tickets.close": () => Effect.succeed({}) }

const req = (tool: ToolDescriptor, over: Partial<PolicyRequest> = {}): PolicyRequest => ({
  agent: ticketAgent,
  tool,
  descriptorHash: descriptorHash(tool),
  amount: 0,
  amountCap: { capped: true, cap: 1000 },
  budgetRemainingPct: 100,
  ...over
})

describe("registry standards", () => {
  it("accepts a valid declaration", () => {
    expect(() => new AgentRegistry().register(ticketAgent, impls)).not.toThrow()
  })
  it("add keeps a valid declaration and fails with a typed error for a bad one, throwing nothing", async () => {
    const registry = new AgentRegistry()
    await Effect.runPromise(registry.add(ticketAgent, impls))
    expect(registry.list()).toHaveLength(1)
    const twice = await Effect.runPromise(Effect.flip(registry.add(ticketAgent, impls)))
    expect(twice).toBeInstanceOf(RegistryError)
    expect(twice.reason).toMatch(/already registered/)
    const bad = { ...ticketAgent, id: "y", tools: [read, { ...write, idempotent: false }] }
    const refused = await Effect.runPromise(Effect.flip(registry.add(bad, impls)))
    expect(refused.reason).toMatch(/must be idempotent/)
    expect(registry.list()).toHaveLength(1)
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
  it("takes the cap from the tenant: up to it needs approval, above it is denied whoever approves", async () => {
    const capped = (cap: number) => ({ capped: true, cap })
    expect(await policy.decide(req(write, { amount: 250, amountCap: capped(250) }))).toBe("require_approval")
    expect(await policy.decide(req(write, { amount: 251, amountCap: capped(250) }))).toBe("deny")
    expect(await policy.isAllowed(req(write, { amount: 251, amountCap: capped(250) }), true)).toBe(false)
    expect(await policy.decide(req(write, { amount: 5000, amountCap: capped(10_000) }))).toBe("require_approval")
    // A cap of 0 lets no call with an amount through; a read carries none.
    expect(await policy.decide(req(write, { amount: 1, amountCap: capped(0) }))).toBe("deny")
    expect(await policy.decide(req(read, { amountCap: capped(0) }))).toBe("allow")
  })
  it("lifts the cap for a tenant that turned it off: any amount still needs approval, and other rules still deny", async () => {
    const off = { capped: false, cap: 1000 }
    expect(await policy.decide(req(write, { amount: 5000, amountCap: off }))).toBe("require_approval")
    expect(await policy.isAllowed(req(write, { amount: 5000, amountCap: off }), false)).toBe(false)
    expect(await policy.isAllowed(req(write, { amount: 5000, amountCap: off }), true)).toBe(true)
    expect(await policy.decide(req(write, { amount: 5000, amountCap: off, budgetRemainingPct: 0 }))).toBe("deny")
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
    const lowTrust = { ...ticketAgent, riskTier: "low_trust" as const, tools: [restricted] }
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
      runtimeLayer({
        tenant: "acme",
        registry,
        policy: CedarPolicyLive,
        limits: fixedLimits(1000),
        brain: Layer.empty as never,
        reporter: Layer.empty as never
      }),
      RecordNone
    )
    const run = (amount: unknown) => Effect.runPromise(Effect.flip(
      checkPolicy({
        tenant: "acme",
        agentId: "ticket-agent",
        tool: "tickets.close",
        args: { ticketId: "t1", credit: amount as number },
        budgetRemainingPct: 100
      }).pipe(Effect.provide(layer))
    ))
    expect((await run("5000"))._tag).toBe("InvalidArgs")
    expect((await run(Number.NaN))._tag).toBe("InvalidArgs")
  })

  it("rounds an amount up, so a fraction above the tenant's cap is over it", async () => {
    const { core, RecordNone, runtimeLayer } = await import("../src/index")
    const { Layer } = await import("effect")
    const registry = new AgentRegistry().register(ticketAgent, impls)
    const decide = (credit: number, cap: number, tenant = "acme", capped = true) =>
      Effect.runPromise(
        core.checkPolicy({
          tenant,
          agentId: "ticket-agent",
          tool: "tickets.close",
          args: { ticketId: "t1", credit },
          budgetRemainingPct: 100
        }).pipe(
          Effect.provide(Layer.mergeAll(
            runtimeLayer({
              tenant,
              registry,
              policy: CedarPolicyLive,
              limits: fixedLimits(cap, { capped }),
              brain: Layer.empty as never,
              reporter: Layer.empty as never
            }),
            RecordNone
          )),
          Effect.match({ onFailure: (e) => e._tag, onSuccess: (d) => d })
        )
      )
    expect(await decide(1000, 1000)).toBe("require_approval")
    expect(await decide(1000.01, 1000)).toBe("deny")
    expect(await decide(999.99, 1000)).toBe("require_approval")
    // A request that names no tenant (from a run begun before tenants were sent) cannot be judged.
    expect(await decide(10, 1000, "")).toBe("PolicyUnavailable")
    // Turned off by the tenant, the cap no longer denies; the call still needs approval.
    expect(await decide(1000.01, 1000, "acme", false)).toBe("require_approval")
  })
})

describe("approval signals", () => {
  const sig = (approvalId: string, approved = true) => ({ approvalId, approved, approver: "alice" })
  it("accepts the decision for the request being waited on", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-1", undefined, sig("appr-1"), "acme")).toEqual(sig("appr-1"))
  })
  it("ignores a decision for another request, or when nothing is pending", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-2", undefined, sig("appr-1"), "acme")).toBeUndefined()
    expect(acceptDecision(undefined, undefined, sig("appr-1"), "acme")).toBeUndefined()
  })
  it("ignores a decision made in another tenant, and takes one from an API that did not say", async () => {
    const { acceptDecision } = await import("../src/signals")
    const from = (tenant: string) => ({ ...sig("appr-1"), tenant })
    expect(acceptDecision("appr-1", undefined, from("globex"), "acme")).toBeUndefined()
    expect(acceptDecision("appr-1", undefined, from("acme"), "acme")).toEqual(from("acme"))
  })
  it("keeps the first decision (a duplicate or a flip does not replace it)", async () => {
    const { acceptDecision } = await import("../src/signals")
    expect(acceptDecision("appr-1", sig("appr-1"), sig("appr-1", false), "acme")).toEqual(sig("appr-1"))
  })
})
