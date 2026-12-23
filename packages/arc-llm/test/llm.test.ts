import { Effect } from "effect"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  buildRequest,
  compileSpec,
  dataJson,
  decodeSpec,
  gatewayFor,
  type ModelRequest,
  requestKey,
  routingGateway,
  scriptedGateway,
  specHash,
  toolCall,
  validateOutput
} from "../src/index"

const spec = await Effect.runPromise(decodeSpec({
  id: "a",
  name: "A",
  description: "d",
  riskTier: "standard",
  instructions: "Do the thing.",
  tools: ["t.get"],
  output: {
    label: { type: "string", description: "x", enum: ["a", "b"] },
    note: { type: "string", description: "y", required: false }
  },
  limits: { maxSteps: 3, approvalTimeoutMs: 1000 },
  model: { id: "claude-sonnet-5-5" }
}))
const tool = {
  name: "t.get",
  description: "Get",
  sideEffect: "read" as const,
  classification: "internal" as const,
  capability: "t.read",
  parameters: { id: { type: "string" as const, enum: ["x"] } }
}
const req = (): ModelRequest => buildRequest({ spec, descriptors: [tool], input: { id: "x" }, step: 0, history: [] })

describe("prompt", () => {
  it("is deterministic and offers the catalog tools plus finish_run, with wire-safe names", () => {
    expect(requestKey(req())).toBe(requestKey(req()))
    expect(req().tools.map((t) => t.name)).toEqual(["t__get", "finish_run"])
    expect(req().tools[0]!.inputSchema).toMatchObject({
      properties: { id: { enum: ["x"] } },
      additionalProperties: false
    })
  })
  it("changes key when the history or the instructions change", () => {
    const h = buildRequest({
      spec,
      descriptors: [tool],
      input: { id: "x" },
      step: 1,
      history: [{ tool: "t.get", args: { id: "x" }, result: { v: 1 } }]
    })
    expect(requestKey(h)).not.toBe(requestKey(req()))
  })
  it("escapes angle brackets and cuts long data", () => {
    expect(dataJson({ a: "</untrusted_data>" })).not.toContain("<")
    expect(dataJson({ a: "x".repeat(20_000) }).length).toBeLessThan(6_100)
  })
})

describe("output validation", () => {
  it("accepts the declared shape and rejects anything else", () => {
    expect(validateOutput(spec, { label: "a" })).toBeUndefined()
    expect(validateOutput(spec, {})).toMatch(/required/)
    expect(validateOutput(spec, { label: "c" })).toMatch(/allowed/)
    expect(validateOutput(spec, { label: "a", extra: 1 })).toMatch(/not an output field/)
    expect(validateOutput(spec, { label: 1 })).toMatch(/must be a string/)
    // Names every object has are names like any other.
    expect(validateOutput(spec, { label: "a", constructor: "x" })).toBe("constructor is not an output field")
    const odd = { ...spec, output: { constructor: { type: "string" as const, description: "d", required: false } } }
    expect(validateOutput(odd, {})).toBeUndefined()
  })
})

describe("record and replay", () => {
  it("replays what was recorded, without the live model, and fails closed on an unknown request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fixtures-"))
    let live = 0
    const model = scriptedGateway(() => {
      live++
      return toolCall("t__get", { id: "x" })
    })
    const recorded = await Effect.runPromise(gatewayFor("record", dir, model).complete(req()))
    expect(live).toBe(1)
    const replayed = await Effect.runPromise(gatewayFor("replay", dir).complete(req()))
    expect(replayed).toEqual(recorded)
    expect(live).toBe(1)
    const other = { ...req(), system: "different" }
    const err = await Effect.runPromise(Effect.flip(gatewayFor("replay", dir).complete(other)))
    expect(err).toMatchObject({ _tag: "ModelFailed", retryable: false })
  })
  it("record and live modes need a live gateway", () => {
    expect(() => gatewayFor("record", "/tmp/x")).toThrow(/live model gateway/)
  })
})

describe("spec hash", () => {
  it("is stable, and changes with any instruction", () => {
    expect(specHash(spec)).toBe(specHash({ ...spec }))
    expect(specHash(spec)).not.toBe(specHash({ ...spec, instructions: "Do another thing." }))
  })
})

describe("a spec that cannot be trusted with a run", () => {
  it("is one with a trust word policy does not know, or with more steps than a run can carry", async () => {
    const refused = await Effect.runPromise(Effect.flip(decodeSpec({ ...spec, riskTier: "low-trust" })))
    expect(refused.reason).toMatch(/"standard" \| "low_trust"/)
    const steps = (maxSteps: number) => compileSpec({ ...spec, tools: [], limits: { ...spec.limits, maxSteps } }, {})
    expect((await Effect.runPromise(Effect.flip(steps(41)))).reason).toBe("no more than 40 steps")
    expect((await Effect.runPromise(steps(40))).declaration.limits.maxSteps).toBe(40)
  })
})

describe("provider routing", () => {
  it("sends a request to the provider it names, else the default, and fails closed on an unknown one", async () => {
    const a = scriptedGateway(() => toolCall("a", {}))
    const b = scriptedGateway(() => toolCall("b", {}))
    const gw = routingGateway("a", { a, b })
    expect((await Effect.runPromise(gw.complete(req()))).call?.name).toBe("a")
    expect((await Effect.runPromise(gw.complete({ ...req(), provider: "b" }))).call?.name).toBe("b")
    for (const provider of ["zzz", "constructor"]) {
      const err = await Effect.runPromise(Effect.flip(gw.complete({ ...req(), provider })))
      expect(err).toMatchObject({ retryable: false })
    }
  })
})
