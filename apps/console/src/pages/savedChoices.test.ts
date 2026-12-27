import type { ApiIntegration } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { type BodyField, payloadOf } from "./bodyChoices"
import { fixedInAddress, goneFrom, savedChoices, savedOperations } from "./savedChoices"

const charge: ApiIntegration["tools"][number] = {
  name: "pay.charge",
  operationId: "charge",
  path: "/charges",
  description: "Charge a card",
  classification: "internal",
  capability: "pay.write",
  method: "POST",
  encoding: "form",
  amountParam: "amount",
  parameters: [
    { name: "account", in: "query", type: "string", required: true },
    { name: "item", in: "body", type: "string", required: false, field: "items[0][name]", description: "What is sold" },
    { name: "amount", in: "body", type: "number", required: true, field: "items[0][unit_amount]", scale: 100 }
  ],
  fixed: [
    { in: "query", field: "expand", value: "none" },
    { in: "body", field: "mode", value: "payment" },
    { in: "body", field: "items[0][quantity]", value: 1 }
  ]
}
const fields: BodyField[] = [
  { field: "mode", type: "string", required: true },
  { field: "note", type: "string", required: false },
  { field: "items[0][name]", type: "string", required: false, description: "The name of the item" },
  { field: "items[0][unit_amount]", type: "integer", required: false },
  { field: "items[0][quantity]", type: "integer", required: false }
]

describe("an integration that is changed", () => {
  it("lists what is offered now, without its document", () => {
    expect(savedOperations([charge, { ...charge, operationId: "list", method: undefined, encoding: undefined }]))
      .toEqual([
        {
          id: "charge",
          method: "POST",
          path: "/charges",
          summary: "",
          parameters: charge.parameters,
          encoding: "form"
        },
        { id: "list", method: "GET", path: "/charges", summary: "", parameters: charge.parameters }
      ])
  })

  it("comes back as it was saved, from the document it was made from", () => {
    expect(payloadOf(fields, savedChoices(charge, fields))).toEqual({
      arguments: [
        { field: "items[0][name]", name: "item", description: "What is sold" },
        { field: "items[0][unit_amount]", name: "amount", required: true, scale: 100 }
      ],
      fixed: [{ field: "mode", value: "payment" }, { field: "items[0][quantity]", value: 1 }]
    })
  })

  it("leaves out what the document has since, unless the API needs it", () => {
    const choices = savedChoices(charge, [
      ...fields,
      { field: "colour", type: "string", required: false },
      { field: "customer", type: "string", required: true }
    ])
    expect([choices["note"]!.use, choices["colour"]!.use]).toEqual(["left", "left"])
    expect(choices["customer"]).toMatchObject({ use: "offered", name: "customer", required: true })
  })

  it("takes the document's words for a value nobody described otherwise", () => {
    const same = { ...charge, parameters: [{ ...charge.parameters[1]!, description: "The name of the item" }] }
    expect(savedChoices(same, fields)["items[0][name]"]).not.toHaveProperty("description")
  })

  it("keeps a value fixed in the address for as long as the API takes it", () => {
    const now = { parameters: [{ name: "expand", in: "query" as const, type: "string" as const, required: false }] }
    expect(fixedInAddress(charge, now)).toEqual([{ field: "expand", value: "none" }])
    expect(fixedInAddress(charge, { parameters: [] })).toEqual([])
    expect(fixedInAddress(undefined, now)).toEqual([])
  })

  it("says which operations a newer document no longer has", () => {
    const [there] = savedOperations([charge])
    const tools = [charge, { ...charge, operationId: "refund" }, { ...charge, operationId: "list" }]
    expect(goneFrom(tools, [there!, { ...there!, id: "list", unsupported: "needs a header parameter" }])).toEqual([
      "refund",
      "list"
    ])
  })
})
