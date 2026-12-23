import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { readOpenApi } from "../src"

// A document comes from outside, and references let a small one say something endless. It is read in the API's own
// process, so one that is made to be expensive has to be refused soon.

type Json = Record<string, unknown>
const G = { $ref: "#/components/schemas/G" }
const many = (n: number, value: unknown) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, value]))
const withBody = (group: Json, operations = 1): Json => ({
  openapi: "3.0.0",
  info: { title: "x" },
  components: { schemas: { G: group } },
  paths: Object.fromEntries(Array.from({ length: operations }, (_, i) => [
    `/x${i}`,
    { post: { operationId: `x${i}`, requestBody: { content: { "application/json": { schema: G } } } } }
  ]))
})

describe("a document that is expensive to read", () => {
  it.each<[string, Json]>([
    ["a group that holds itself many times", withBody({ type: "object", properties: many(12, G) })],
    [
      "a required group with a value at each level",
      withBody({
        type: "object",
        required: [...Object.keys(many(12, G)), "v"],
        properties: { ...many(12, G), v: { type: "string" } }
      })
    ],
    [
      "one long list of values, used everywhere",
      withBody(
        {
          type: "object",
          properties: many(200, { $ref: "#/components/schemas/G/values" }),
          values: {
            type: "string",
            enum: Array.from({ length: 50_000 }, (_, i) => String(i))
          }
        },
        50
      )
    ]
  ])("is refused: %s", async (_, document) => {
    const before = performance.now()
    const refused = await Effect.runPromise(Effect.flip(readOpenApi(document)))
    expect(refused.reason).toContain("says too much to be read")
    expect(performance.now() - before).toBeLessThan(5_000)
  })

  it("is not one that merely refers to itself, as filters do", async () => {
    const filter = {
      type: "object",
      properties: {
        and: { type: "array", items: G },
        or: { type: "array", items: G },
        not: G,
        field: { type: "string" }
      }
    }
    const { operations } = await Effect.runPromise(readOpenApi(withBody(filter, 50)))
    expect(operations).toHaveLength(50)
    expect(operations[0]!.unsupported).toBeUndefined()
    expect(operations[0]!.fields!.map((f) => f.field)).toContain("and[0][not][field]")
  })
})
