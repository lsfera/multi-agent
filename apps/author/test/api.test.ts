// An API's document: what can be a tool, and the part of it a pack needs.
import { type ApiDocument, readOpenApi } from "@agent-platform/arc-mcp"
import { draftRequest } from "@agent-platform/control-api/authoring"
import { Effect } from "effect"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { addApi, readApi, trimmed } from "../src/api"
import { checkPack, newPack } from "../src/pack"
import { change, ok, refusal, temporary } from "./support"

const wide = {
  openapi: "3.0.3",
  info: { title: "Shop", version: "1" },
  servers: [{ url: "https://shop.example.com/v1" }],
  tags: [{ name: "orders" }],
  paths: {
    "/orders/{id}": {
      parameters: [{ $ref: "#/components/parameters/Id" }],
      get: {
        operationId: "getOrder",
        summary: "One order",
        responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } }
      },
      delete: { operationId: "cancelOrder", summary: "Cancel an order" }
    },
    "/refunds": {
      post: {
        operationId: "refund",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Refund" } } } }
      }
    },
    "/export": {
      get: {
        operationId: "exportAll",
        summary: "Everything",
        parameters: [{ name: "X-Mode", in: "header", required: true, schema: { type: "string" } }]
      }
    }
  },
  components: {
    parameters: { Id: { name: "id", in: "path", required: true, schema: { $ref: "#/components/schemas/Ref~1Id" } } },
    schemas: {
      "Ref/Id": { type: "string" },
      Order: { type: "object", properties: { lines: { type: "array", items: { $ref: "#/components/schemas/Line" } } } },
      Line: { type: "object" },
      Refund: {
        type: "object",
        required: ["amount", "customer"],
        properties: { amount: { type: "number" }, customer: { $ref: "#/components/schemas/Customer" } }
      },
      Customer: { type: "object", required: ["name"], properties: { name: { type: "string" } } }
    }
  }
}

let document: string
beforeAll(async () => {
  document = join(await temporary(), "shop.json")
  await writeFile(document, JSON.stringify(wide))
})
const pack = async () => {
  const folder = join(await temporary(), "desk")
  await ok(newPack(folder))
  return folder
}

describe("reading a document", () => {
  it("lists what can be a tool, what changes something, and what cannot and why", async () => {
    const said = await ok(readApi(document, {}))
    expect(said).toContain("Shop: 4 of 4 operations, at https://shop.example.com/v1.")
    expect(said).toContain("- getOrder: GET /orders/{id}. One order")
    expect(said).toContain("- cancelOrder: DELETE /orders/{id} (changes something). Cancel an order")
    expect(said).toMatch(/- exportAll: GET \/export\. Cannot be a tool: .*X-Mode/)
  })
  it("is narrowed by words, and tells all of the operations named", async () => {
    expect(await ok(readApi(document, { find: "order CANCEL" }))).toMatch(/1 of 4 operations match.*\n- cancelOrder/)
    const said = await ok(readApi(document, { operations: ["refund"] }))
    expect(said).toContain("amount: number")
    expect(said).toContain("customer[name]: string")
    expect(await refusal(readApi(document, { operations: ["nope"] }))).toBe("the document has no operation nope")
  })
  it("says what to do about a file that is not JSON", async () => {
    const yaml = join(await temporary(), "shop.yaml")
    await writeFile(yaml, "openapi: 3.0.3\n")
    expect(await refusal(readApi(yaml, {}))).toContain("a YAML document has to be turned into JSON")
    expect(await refusal(readApi(`${yaml}.none`, {}))).toContain("cannot read")
  })
})

describe("the part of a document a pack needs", () => {
  const operations = (d: unknown): ApiDocument["operations"] => Effect.runSync(readOpenApi(d)).operations
  it("keeps the chosen operations as they were and nothing else", () => {
    const chosen = operations(wide).filter((o) => ["getOrder", "refund"].includes(o.id))
    const small = trimmed(wide, chosen)
    expect(operations(small)).toEqual(chosen)
    // What only an answer points to is not carried along.
    expect(Object.keys((small.components as typeof wide.components).schemas).sort()).toEqual([
      "Customer",
      "Ref/Id",
      "Refund"
    ])
    expect(JSON.stringify(small)).not.toMatch(/cancelOrder|exportAll|responses|"tags"/)
  })
  it("ends when a document points to itself", () => {
    const loop = { ...wide, components: { ...wide.components, schemas: { ...wide.components.schemas } } }
    loop.components.schemas.Customer = { $ref: "#/components/schemas/Refund" } as never
    const refund = { method: "POST", path: "/refunds" } as const
    expect(Object.keys((trimmed(loop, [refund]).components as { schemas: object }).schemas)).toHaveLength(2)
  })
})

describe("adding an API to a pack", () => {
  const shop = (over: object = {}) => ({ id: "shop", document, operations: ["getOrder", "refund"], ...over })

  it("writes two files that the platform takes, with a careful word for what it returns", async () => {
    const folder = await pack()
    expect(await ok(addApi(folder, shop()))).toMatch(/- shop\.getOrder\n- shop\.refund/)
    const [api, kept] = await Promise.all(
      ["shop.json", "shop.openapi.json"].map(async (n) =>
        JSON.parse(await readFile(join(folder, "integrations", n), "utf8"))
      )
    )
    expect(api).toEqual({
      id: "shop",
      baseUrl: "https://shop.example.com/v1",
      operations: [
        { id: "getOrder", description: "One order", classification: "confidential" },
        {
          id: "refund",
          description: "TODO: what it does, for the agent",
          classification: "confidential",
          // What the API needs from inside the body is offered too, or it could not be called.
          arguments: [{ field: "amount", name: "amount" }, { field: "customer[name]", name: "customer_name" }]
        }
      ]
    })
    expect(await Effect.runPromise(draftRequest({ ...api, document: kept }))).toMatchObject({
      tools: [{ name: "shop.getOrder" }, { name: "shop.refund" }]
    })
    await change(join(folder, "agents/desk.spec.json"), (a) => ({ ...a, tools: [...a.tools, "shop.refund"] }))
    const said = await ok(checkPack(folder))
    expect(said).toContain("changes  shop.refund (confidential): a person approves each call\n")
    expect(said).toContain("shop.refund changes something and takes amount: if that is money")
    expect(said).toContain("shop.refund still says TODO")
    expect(said).toContain("no agent uses shop.getOrder")
  })

  it("writes nothing over, and nothing the platform would refuse", async () => {
    const folder = await pack()
    const before = await readFile(join(folder, "integrations/desk.json"), "utf8")
    expect(await refusal(addApi(folder, shop({ id: "desk" })))).toContain("is already there")
    expect(await readFile(join(folder, "integrations/desk.json"), "utf8")).toBe(before)
    expect(await refusal(addApi(folder, shop({ id: "../out" })))).toContain("cannot be an API's id")
    expect(await refusal(addApi(folder, shop({ operations: [] })))).toBe("name at least one operation")
    expect(await refusal(addApi(folder, shop({ operations: ["nope"] })))).toBe("the document has no operation nope")
    expect(await refusal(addApi(folder, shop({ operations: ["exportAll"] })))).toMatch(
      /^exportAll cannot be a tool: .*X-Mode/
    )
    expect(await refusal(addApi(folder, shop({ address: "ftp://x" })))).toMatch(/^shop: /)
    expect(await refusal(addApi(await temporary(), shop()))).toContain("holds no pack.json")
    expect(await refusal(readApi(join(folder, "integrations/shop.json"), {}))).toContain("cannot read")
  })

  it("asks for the address a document does not say", async () => {
    const folder = await pack()
    const silent = join(await temporary(), "silent.json")
    await writeFile(silent, JSON.stringify({ ...wide, servers: undefined }))
    expect(await refusal(addApi(folder, shop({ document: silent })))).toContain("give its address")
    await ok(addApi(folder, shop({ document: silent, address: "https://shop.example.com" })))
    expect(await readFile(join(folder, "integrations/shop.json"), "utf8")).toContain(`"https://shop.example.com"`)
  })
})
