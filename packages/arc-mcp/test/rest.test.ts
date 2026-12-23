import { staticSecrets } from "@agent-platform/arc-config"
import { Effect } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { createServer, type Server } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chooseOperations,
  decodeIntegration,
  draftTools,
  type Integration,
  isInternalAddress,
  KEY_HEADER,
  manifestOf,
  mcpCatalog,
  readOpenApi,
  serveRest,
  urlFor
} from "../src"
import { send } from "../src/rest/outbound"

// An invented API, so nothing here depends on a real service.
const document = {
  openapi: "3.0.3",
  info: { title: "Parcels", version: "1" },
  servers: [{ url: "https://api.parcels.example/v1" }],
  components: {
    parameters: { ParcelId: { name: "parcelId", in: "path", required: true, schema: { type: "string" } } }
  },
  paths: {
    "/parcels": {
      get: {
        operationId: "listParcels",
        summary: "List parcels",
        parameters: [
          { name: "status", in: "query", schema: { type: "string", enum: ["sent", "lost"] } },
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "tags", in: "query", schema: { type: "array", items: { type: "string" } } }
        ]
      },
      post: { operationId: "createParcel" }
    },
    "/parcels/{parcelId}": {
      parameters: [{ $ref: "#/components/parameters/ParcelId" }],
      get: { operationId: "getParcel", summary: "One parcel" },
      delete: { operationId: "deleteParcel" }
    },
    "/bookings": {
      post: {
        operationId: "book",
        summary: "Book a collection",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["parcelId", "price", "name"],
                properties: {
                  parcelId: { type: "string" },
                  price: { type: "number" },
                  name: { type: "string" },
                  seats: { type: "integer" },
                  extras: { type: "array", items: { type: "string" } }
                }
              }
            }
          }
        }
      }
    },
    "/labels": {
      post: {
        operationId: "printLabels",
        requestBody: {
          content: {
            "application/json": {
              schema: { type: "object", required: ["ids"], properties: { ids: { type: "array" } } }
            }
          }
        }
      }
    },
    "/search": {
      get: {
        operationId: "search",
        parameters: [{ name: "x-trace", in: "header", required: true, schema: { type: "string" } }]
      }
    }
  }
}

const read = () => Effect.runPromise(readOpenApi(document))

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const seen: Array<{ url: string; key: string }> = []
const posted: Array<{ url: string; idempotency: string; body: unknown }> = []
const upstream = createServer((request, response) => {
  const key = String(request.headers["ocp-apim-subscription-key"] ?? "")
  if (request.method === "POST") {
    let body = ""
    request.on("data", (d) => (body += d))
    request.on("end", () => {
      posted.push({
        url: request.url ?? "",
        idempotency: String(request.headers["idempotency-key"] ?? ""),
        body: JSON.parse(body)
      })
      response.writeHead(201).end(JSON.stringify({ booking: "B-1" }))
    })
    return
  }
  seen.push({ url: request.url ?? "", key })
  if (!key.startsWith("key-")) return void response.writeHead(401).end()
  if (request.url === "/v1/parcels/big") return void response.end("x".repeat(40_000))
  if (request.url === "/v1/parcels/moved") return void response.writeHead(302, { location: "/v1/parcels" }).end()
  response.end(JSON.stringify({ url: request.url, echoed: key }))
})

let baseUrl = ""
let integration: Integration
const closers: Array<() => Promise<unknown>> = []

beforeAll(async () => {
  baseUrl = `${await listen(upstream)}/v1`
  integration = await Effect.runPromise(decodeIntegration({
    id: "parcels",
    baseUrl,
    subscription: { header: "Ocp-Apim-Subscription-Key" },
    tools: draftTools("parcels", await read(), ["listParcels", "getParcel"])
  }))
})

afterAll(async () => {
  for (const close of closers) await close()
  upstream.close()
})

const start = async (options: Partial<Parameters<typeof serveRest>[0]> = {}) => {
  const server = await serveRest({ integration, internalHosts: new Set(["127.0.0.1"]), ...options })
  closers.push(server.close)
  return server.url
}

const call = async (
  url: string,
  tool: string,
  args: Record<string, string | number | boolean>,
  o: { jobId?: string; key?: string | undefined; manifest?: Integration } = { key: "key-shared" }
) => {
  const program = Effect.gen(function*() {
    const catalog = yield* mcpCatalog({
      manifest: manifestOf(o.manifest ?? integration),
      connections: { acme: { transport: "http", url } },
      secrets: staticSecrets({}),
      callKey: ({ jobId }) => Effect.succeed(jobId ? `key-of-${jobId}` : o.key)
    })
    const found = catalog[tool]
    if (!found) return yield* Effect.die(new Error(`no tool ${tool}`))
    return yield* found.impl(args, {
      tenant: "acme",
      idempotencyKey: "run-1:2:parcels.book",
      ...(o.jobId ? { jobId: o.jobId } : {})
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

describe("reading an OpenAPI document", () => {
  it("lists GET, POST, PUT, PATCH and DELETE operations and says why the others cannot be offered", async () => {
    const api = await read()
    expect(api.suggestedBaseUrl).toBe("https://api.parcels.example/v1")
    expect(Object.fromEntries(api.operations.map((o) => [o.id, o.unsupported ?? "ok"]))).toEqual({
      listParcels: "ok",
      createParcel: "ok",
      getParcel: "ok",
      deleteParcel: "ok",
      book: "ok",
      printLabels: "needs a field with no single value in it: ids",
      search: "needs a header parameter: x-trace"
    })
    // A field that can be left out and is not a single value is left out.
    expect(api.operations.find((o) => o.id === "book")?.parameters.map((p) => `${p.in} ${p.name}`)).toEqual([
      "body parcelId",
      "body price",
      "body name",
      "body seats"
    ])
    expect(api.operations.find((o) => o.id === "listParcels")?.parameters.map((p) => p.name)).toEqual([
      "status",
      "limit"
    ])
  })

  it("chooses by allow list or by block list, and refuses what it cannot offer", async () => {
    const api = await read()
    const choose = (choice: Parameters<typeof chooseOperations>[1]) =>
      Effect.runPromise(chooseOperations(api, choice).pipe(Effect.catch((e) => Effect.succeed(e.reason))))
    expect(await choose({ only: ["getParcel"] })).toEqual(["getParcel"])
    expect(await choose({ allExcept: ["getParcel", "book"] })).toEqual(["listParcels", "createParcel", "deleteParcel"])
    expect(await choose({ only: ["nothing"] })).toBe("no operation nothing")
    expect(await choose({ only: ["search"] })).toBe("search cannot be offered as a tool")
  })

  it("rejects what is not OpenAPI 3", async () => {
    await expect(Effect.runPromise(readOpenApi({ swagger: "2.0" }))).rejects.toThrow(/not an OpenAPI 3/)
  })
})

describe("addresses", () => {
  it("tells internal from public", () => {
    for (
      const a of ["127.0.0.1", "10.1.2.3", "172.20.0.2", "192.168.1.1", "169.254.169.254", "::1", "fd00::1"]
    ) expect(isInternalAddress(a), a).toBe(true)
    expect(isInternalAddress("::ffff:127.0.0.1")).toBe(true)
    // Addresses that carry an IPv4 one, or reach nothing public: a network's own NAT64, Teredo, 6to4, discard, site-local.
    for (const a of ["64:ff9b::a00:1", "64:ff9b:1::a00:1", "2001:0:a00:1::1", "2002:a00:1::1", "100::1", "fec0::1"]) {
      expect(isInternalAddress(a), a).toBe(true)
    }
    expect(isInternalAddress("93.184.216.34")).toBe(false)
    expect(isInternalAddress("2606:2800:220:1::1")).toBe(false)
    expect(isInternalAddress("2001:4860:4860::8888")).toBe(false)
  })
})

describe("the REST server", () => {
  it("judges the address a name resolves to", async () => {
    expect(await send(new URL("https://localhost:1/"), {}, new Set(), { method: "GET", maxBytes: 1024 })).toEqual({
      failure: "blocked_address"
    })
  })

  it("refuses two tools with one name", async () => {
    const twice = { ...integration, tools: [integration.tools[0], integration.tools[0]] }
    await expect(Effect.runPromise(decodeIntegration(twice))).rejects.toThrow(/share a name/)
  })

  it("sends each call's own key and never returns it", async () => {
    const url = await start()
    seen.length = 0
    const listed = await call(url, "parcels.listParcels", { status: "lost", limit: 2 }, { jobId: "a" })
    await call(url, "parcels.listParcels", {}, { jobId: "b" })
    expect(seen).toEqual([
      { url: "/v1/parcels?status=lost&limit=2", key: "key-of-a" },
      { url: "/v1/parcels", key: "key-of-b" }
    ])
    expect(JSON.stringify(listed)).toContain("[key]")
    expect(JSON.stringify(listed)).not.toContain("key-of-a")
  })

  it("keeps an argument inside its part of the path", async () => {
    const url = await start()
    seen.length = 0
    await call(url, "parcels.getParcel", { parcelId: "a/../../admin?x=1" })
    expect(seen.map((s) => s.url)).toEqual(["/v1/parcels/a%2F..%2F..%2Fadmin%3Fx%3D1"])
    const tool = integration.tools.find((t) => t.operationId === "getParcel")!
    expect(urlFor(baseUrl, tool, { parcelId: ".." })).toBeUndefined()
  })

  it("leaves out an optional argument that was not given, also when every object has something of that name", () => {
    const tool = integration.tools.find((t) => t.operationId === "listParcels")!
    const odd = { ...tool, parameters: [{ ...tool.parameters[0]!, name: "constructor", required: false }] }
    expect(urlFor(baseUrl, odd, {})?.search).toBe("")
  })

  it("answers with a code when the API fails", async () => {
    const url = await start()
    expect(await call(url, "parcels.listParcels", {}, { key: "wrong" })).toEqual({ failed: "server_error" })
    expect(await call(url, "parcels.getParcel", { parcelId: "big" })).toEqual({ failed: "server_error" })
    expect(await call(url, "parcels.getParcel", { parcelId: "moved" })).toEqual({ failed: "server_error" })
  })

  it("does not call without a key", async () => {
    const url = await start()
    seen.length = 0
    expect(await call(url, "parcels.listParcels", {}, { key: undefined })).toEqual({ failed: "no_key" })
    expect(seen).toEqual([])
  })

  it("does not reach an internal host that was not allowed", async () => {
    const url = await start({ internalHosts: new Set() })
    seen.length = 0
    expect(await call(url, "parcels.listParcels", {})).toEqual({ failed: "server_error" })
    expect(seen).toEqual([])
  })

  it("does not match a manifest drawn from different choices", async () => {
    const url = await start()
    const other = { ...integration, tools: integration.tools.map((t) => ({ ...t, parameters: [] })) }
    const failed = await call(url, "parcels.listParcels", {}, { key: "key-shared", manifest: other })
    expect(JSON.stringify(failed)).toMatch(/input schema/)
  })

  it("with a fixed token, accepts that one and no other", async () => {
    const url = await start({ auth: { token: "only-this-process" } })
    const status = async (authorization?: string) =>
      (await fetch(url, { method: "POST", headers: authorization ? { authorization } : {} })).status
    expect(await status()).toBe(401)
    expect(await status("Bearer only-this")).toBe(401)
    expect(await status("Bearer only-this-process")).not.toBe(401)
  })

  it("accepts only tokens from its issuer for its audience", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256")
    const jwk = { ...await exportJWK(publicKey), kid: "1", alg: "RS256" }
    let issuer = ""
    const idp = createServer((request, response) => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify(
        request.url === "/keys" ? { keys: [jwk] } : { issuer, jwks_uri: `${issuer}/keys` }
      ))
    })
    issuer = await listen(idp)
    closers.push(async () => idp.close())
    const url = await start({ auth: { issuer, audience: "mcp-parcels-acme" } })
    const token = (audience: string) =>
      new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "1" }).setIssuer(issuer).setAudience(audience)
        .setExpirationTime("1m").sign(privateKey)
    const status = async (authorization?: string) =>
      (await fetch(url, {
        method: "POST",
        headers: { [KEY_HEADER]: "key-1", ...(authorization ? { authorization } : {}) }
      })).status
    expect(await status()).toBe(401)
    expect(await status(`Bearer ${await token("someone-else")}`)).toBe(401)
    expect(await status(`Bearer ${await token("mcp-parcels-acme")}`)).not.toBe(401)
  })
})

describe("a write", () => {
  const booking = async () => {
    const [book] = draftTools("parcels", await read(), ["book"])
    return { ...integration, tools: [{ ...book!, amountParam: "price" }] }
  }

  it("is offered as one, with its amount and ids for an approver and nothing else", async () => {
    const [tool] = manifestOf(await Effect.runPromise(decodeIntegration(await booking()))).tools
    expect(tool).toMatchObject({
      sideEffect: "write",
      capability: "parcels.write",
      amountField: "price",
      summaryFields: ["parcelId", "price"]
    })
  })

  it("is posted with the call's idempotency key and only the values it was given", async () => {
    const offered = await Effect.runPromise(decodeIntegration(await booking()))
    const server = await serveRest({ integration: offered, internalHosts: new Set(["127.0.0.1"]) })
    closers.push(server.close)
    posted.length = 0
    const args = { parcelId: "P-1", price: 12.5, name: "Ada", seats: 2 }
    const out = await call(server.url, "parcels.book", args, { key: "key-shared", manifest: offered })
    expect(JSON.stringify(out)).toContain("B-1")
    expect(posted).toEqual([{ url: "/v1/bookings", idempotency: "run-1:2:parcels.book", body: args }])
  })

  it("needs an amount that is always there", async () => {
    const offered = await booking()
    for (const amountParam of ["name", "seats", "nothing"]) {
      const bad = { ...offered, tools: [{ ...offered.tools[0]!, amountParam }] }
      await expect(Effect.runPromise(decodeIntegration(bad)), amountParam).rejects.toThrow(/required number/)
    }
    const read = { ...integration, tools: [{ ...integration.tools[0]!, amountParam: "limit" }] }
    await expect(Effect.runPromise(decodeIntegration(read))).rejects.toThrow(/required number/)
  })
})
