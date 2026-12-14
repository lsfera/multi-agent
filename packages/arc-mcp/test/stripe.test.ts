import { staticSecrets } from "@agent-platform/arc-config"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  decodeIntegration,
  draftTools,
  type Integration,
  manifestOf,
  mcpCatalog,
  readOpenApi,
  serveRest,
  shapeTool,
  type ToolChoice
} from "../src"

// A Stripe-shaped write: a form encoded body with nested fields, a bearer key, an amount the model gives in dollars and
// the API takes in cents, values fixed by the administrator, and an answer cut down to what the model needs. The
// document is the travel demo's cut of Stripe's own; the API is a stand-in here, so nothing reaches Stripe.

const document = JSON.parse(
  readFileSync(new URL("../../../agents/examples/travel/stripe-openapi.json", import.meta.url), "utf8")
) as unknown

const choice: ToolChoice = {
  arguments: [
    {
      field: "line_items[0][price_data][product_data][name]",
      name: "flight",
      description: "What is paid for",
      required: true
    },
    { field: "line_items[0][price_data][unit_amount]", name: "amount", required: true, scale: 100 },
    { field: "customer_email", name: "email" }
  ],
  fixed: [
    { field: "mode", value: "payment" },
    { field: "line_items[0][price_data][currency]", value: "usd" },
    { field: "line_items[0][quantity]", value: 1 },
    { field: "success_url", value: "http://localhost:5173/" }
  ],
  keep: ["id", "url", "amount_total"]
}

interface Received {
  method: string
  url: string
  authorization: string
  idempotency: string
  type: string
  body: string
}
const received: Received[] = []
const header = (request: IncomingMessage, name: string) => String(request.headers[name] ?? "")
const upstream = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    received.push({
      method: request.method ?? "",
      url: request.url ?? "",
      authorization: header(request, "authorization"),
      idempotency: header(request, "idempotency-key"),
      type: header(request, "content-type"),
      body
    })
    const amount = Number(new URLSearchParams(body).get("line_items[0][price_data][unit_amount]"))
    response.end(JSON.stringify({
      id: "cs_test_1",
      object: "checkout.session",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      amount_total: amount,
      payment_method_types: ["card"],
      // An API may echo what it was given, the key included.
      echoed: header(request, "authorization"),
      filler: "x".repeat(40_000)
    }))
  })
})

let baseUrl = ""
let integration: Integration
const closers: Array<() => Promise<unknown>> = []

beforeAll(async () => {
  baseUrl = await new Promise<string>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      const address = upstream.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )
  const api = await Effect.runPromise(readOpenApi(document))
  const operation = api.operations.find((o) => o.id === "PostCheckoutSessions")!
  const [drafted] = draftTools("stripe", api, [operation.id])
  const shaped = shapeTool({ ...drafted!, amountParam: "amount" }, operation, choice)
  if (typeof shaped === "string") throw new Error(shaped)
  integration = await Effect.runPromise(decodeIntegration({
    id: "stripe",
    baseUrl,
    subscription: { header: "Authorization", scheme: "bearer" },
    tools: [shaped]
  }))
})

afterAll(async () => {
  for (const close of closers) await close()
  upstream.close()
})

const call = async (args: Record<string, string | number | boolean>) => {
  const server = await serveRest({ integration, internalHosts: new Set(["127.0.0.1"]) })
  closers.push(server.close)
  const program = Effect.gen(function*() {
    const catalog = yield* mcpCatalog({
      manifest: manifestOf(integration),
      connections: { acme: { transport: "http", url: server.url } },
      secrets: staticSecrets({}),
      callKey: () => Effect.succeed("sk_test_123")
    })
    return yield* catalog["stripe.PostCheckoutSessions"]!.impl(args, {
      tenant: "acme",
      idempotencyKey: "run-1:3:stripe.PostCheckoutSessions"
    } as never)
  })
  return Effect.runPromise(
    Effect.scoped(program).pipe(
      Effect.match({
        onFailure: (e) => ({ failed: "cause" in e ? String(e.cause) : e.reason }),
        onSuccess: (v) => v as unknown
      })
    )
  )
}

describe("an API as Stripe has it", () => {
  it("is read from its description: a form encoded POST with nested values", async () => {
    const api = await Effect.runPromise(readOpenApi(document))
    const operation = api.operations.find((o) => o.id === "PostCheckoutSessions")
    expect(operation).toMatchObject({ method: "POST", encoding: "form" })
    expect(operation?.unsupported).toBeUndefined()
    expect(operation?.fields?.map((f) => f.field)).toContain("line_items[0][price_data][product_data][name]")
    // Free-form keys (metadata) cannot be offered one by one, so they are not listed.
    expect(operation?.fields?.some((f) => f.field.startsWith("metadata"))).toBe(false)
  })

  it("offers the model flat values only, with the amount in dollars for policy and approvers", () => {
    const [tool] = manifestOf(integration).tools
    expect(tool).toMatchObject({ sideEffect: "write", amountField: "amount", summaryFields: ["amount"] })
    expect(Object.keys(tool!.parameters)).toEqual(["flight", "amount", "email"])
    expect(tool!.parameters.amount).toMatchObject({ type: "number" })
  })

  it("sends a form with the fixed values, the amount in cents, the bearer key and the idempotency key", async () => {
    received.length = 0
    const out = await call({ flight: "NZ123 Auckland to Melbourne", amount: 212.5 })
    expect(received).toHaveLength(1)
    const [sent] = received
    expect(sent).toMatchObject({
      method: "POST",
      url: "/v1/checkout/sessions",
      authorization: "Bearer sk_test_123",
      idempotency: "run-1:3:stripe.PostCheckoutSessions",
      type: "application/x-www-form-urlencoded"
    })
    expect(Object.fromEntries(new URLSearchParams(sent!.body))).toEqual({
      mode: "payment",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][quantity]": "1",
      success_url: "http://localhost:5173/",
      "line_items[0][price_data][product_data][name]": "NZ123 Auckland to Melbourne",
      "line_items[0][price_data][unit_amount]": "21250"
    })
    // Only the kept fields come back, though the answer was larger than a model is given whole.
    expect(JSON.stringify(out)).toContain("https://checkout.stripe.com/c/pay/cs_test_1")
    expect(JSON.stringify(out)).toContain("21250")
    expect(JSON.stringify(out)).not.toContain("sk_test_123")
    expect(JSON.stringify(out)).not.toContain("filler")
  })

  it("refuses an amount with a fraction of a cent, and calls nothing", async () => {
    received.length = 0
    expect(await call({ flight: "NZ123", amount: 212.505 })).toEqual({ failed: "server_error" })
    expect(received).toEqual([])
  })

  it("is not saved while a value the API needs is neither offered nor fixed", async () => {
    const api = await Effect.runPromise(readOpenApi(document))
    const operation = api.operations.find((o) => o.id === "PostCheckoutSessions")!
    const [drafted] = draftTools("stripe", api, [operation.id])
    const withoutCurrency = { ...choice, fixed: choice.fixed!.filter((f) => !f.field.endsWith("[currency]")) }
    expect(shapeTool(drafted!, operation, withoutCurrency)).toBe(
      "PostCheckoutSessions needs line_items[0][price_data][currency]: offer it to the agent or fix it"
    )
    expect(shapeTool(drafted!, operation, { ...choice, fixed: [{ field: "mode", value: "refund" }] })).toBe(
      "mode cannot be \"refund\""
    )
    expect(shapeTool(drafted!, operation, { ...choice, fixed: [...choice.fixed!, { field: "nope", value: 1 }] })).toBe(
      "PostCheckoutSessions has no field nope"
    )
  })
})
