import { describe, expect, it } from "vitest"
import { type BodyField, defaultChoices, fixedValue, keepOf, nameOf, payloadOf } from "./bodyChoices"

const fields: BodyField[] = [
  { field: "mode", type: "string", required: false, enum: ["payment", "setup"] },
  {
    field: "line_items[0][price_data][currency]",
    type: "string",
    required: false,
    neededWith: "line_items[0][price_data]"
  },
  { field: "line_items[0][price_data][unit_amount]", type: "integer", required: false },
  { field: "line_items[0][quantity]", type: "integer", required: false },
  { field: "tags[0]", type: "string", required: false }
]

describe("choosing what a body holds", () => {
  it("names a value after the last name in its field", () => {
    expect(nameOf("line_items[0][price_data][unit_amount]")).toBe("unit_amount")
    expect(nameOf("tags[0]")).toBe("tags")
    expect(nameOf("mode")).toBe("mode")
  })

  it("offers the top level values and leaves nested ones out, as the API would be taken whole", () => {
    const choices = defaultChoices(fields)
    expect(Object.entries(choices).map(([f, c]) => [f, c.use])).toEqual([
      ["mode", "offered"],
      ["line_items[0][price_data][currency]", "left"],
      ["line_items[0][price_data][unit_amount]", "left"],
      ["line_items[0][quantity]", "left"],
      ["tags[0]", "left"]
    ])
  })

  it("reads a fixed value as its field's kind", () => {
    expect(fixedValue(fields[0]!, "payment")).toBe("payment")
    expect(fixedValue(fields[0]!, "refund")).toBeUndefined()
    expect(fixedValue(fields[3]!, "1")).toBe(1)
    expect(fixedValue(fields[3]!, "1.5")).toBeUndefined()
    expect(fixedValue(fields[3]!, "")).toBeUndefined()
    expect(fixedValue({ field: "b", type: "boolean", required: false }, "false")).toBe(false)
  })

  it("sends what was offered and fixed, and says what is wrong", () => {
    const choices = defaultChoices(fields)
    const chosen = {
      ...choices,
      mode: { ...choices.mode!, use: "fixed" as const, value: "payment" },
      "line_items[0][price_data][currency]": {
        ...choices["line_items[0][price_data][currency]"]!,
        use: "fixed" as const,
        value: "usd"
      },
      "line_items[0][price_data][unit_amount]": {
        ...choices["line_items[0][price_data][unit_amount]"]!,
        use: "offered" as const,
        name: "amount",
        required: true,
        scale: 100 as const
      }
    }
    expect(payloadOf(fields, chosen)).toEqual({
      arguments: [{ field: "line_items[0][price_data][unit_amount]", name: "amount", required: true, scale: 100 }],
      fixed: [{ field: "mode", value: "payment" }, { field: "line_items[0][price_data][currency]", value: "usd" }]
    })
    expect(payloadOf(fields, { ...chosen, mode: { ...chosen.mode, value: "refund" } })).toEqual({
      problem: "mode needs a string (payment, setup)"
    })
    const twice = { ...chosen, "tags[0]": { ...choices["tags[0]"]!, use: "offered" as const, name: "amount" } }
    expect(payloadOf(fields, twice)).toEqual({ problem: "two values are offered as amount" })
  })

  it("reads kept answer fields from a list typed with commas or spaces", () => {
    expect(keepOf(" id, url  status,")).toEqual(["id", "url", "status"])
    expect(keepOf("")).toEqual([])
  })
})
