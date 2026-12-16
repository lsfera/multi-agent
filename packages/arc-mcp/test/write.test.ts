import { staticSecrets } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { startTripDirectory, tripCatalogRoot } from "@agent-platform/testing"
import { Effect, Exit, Schema } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Connection, loadEntry, type Manifest, ManifestSchema, mcpCatalog } from "../src"
import { INPUT_SCHEMA, serveHttp } from "./fake-server.mjs"

// Writes through servers we did not write. A real one (the Toolbox over Postgres) shows that a repeated call does the
// work once; the test server shows what a write with no way to tell a repeat is offered as.

const at = (url: string): Connection => ({ transport: "http", url })
const none = staticSecrets({})

describe("what a manifest may say about a write", () => {
  const tool = {
    name: "kb.add",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Adds",
    sideEffect: "write",
    classification: "internal",
    capability: "kb.write",
    parameters: { query: { type: "string" } },
    result: { kind: "text" }
  }
  const decode = (patch: Record<string, unknown>) =>
    Effect.runPromiseExit(
      Schema.decodeUnknownEffect(ManifestSchema)({
        server: { id: "fake", name: "fake", version: "1.0.0" },
        tools: [{ ...tool, ...patch }]
      })
    )

  it.each([
    ["nothing about repeats", {}],
    ["a key argument that is also the model's", { idempotency: { argument: "query" } }],
    ["a repeat rule on a read", { sideEffect: "read", idempotency: "none" }],
    ["an amount that is not a number", { idempotency: "none", amountField: "query" }],
    [
      "an amount approvers would not see",
      { idempotency: "none", parameters: { sum: { type: "number" } }, amountField: "sum" }
    ],
    ["a read's amount that is not a number", { sideEffect: "read", amountField: "query" }]
  ])("refuses %s", async (_, patch) => {
    expect(Exit.isFailure(await decode(patch))).toBe(true)
  })

  it("takes a write that says how a repeat is handled", async () => {
    expect(Exit.isSuccess(await decode({ idempotency: "none" }))).toBe(true)
  })

  it("offers a write with no key as one called at most once", async () => {
    const server = await serveHttp()
    try {
      const manifest = Schema.decodeUnknownSync(ManifestSchema)({
        server: { id: "fake", name: "fake", version: "1.0.0" },
        tools: [{ ...tool, idempotency: "none" }]
      })
      const descriptor = await Effect.runPromise(Effect.scoped(
        Effect.map(
          mcpCatalog({ manifest, connections: { acme: at(server.url) }, secrets: none }),
          (c) => c["kb.add"]!.descriptor
        )
      ))
      expect(descriptor).toMatchObject({ sideEffect: "write", atMostOnce: true })
      expect(descriptor.idempotent).toBeUndefined()
    } finally {
      await server.close()
    }
  })
})

describe("the traveller directory: a real server with a write", () => {
  let directory: Awaited<ReturnType<typeof startTripDirectory>>
  let manifest: Manifest
  beforeAll(async () => {
    directory = await startTripDirectory()
    manifest = (await Effect.runPromise(loadEntry(tripCatalogRoot, "trip-directory"))).manifest
  }, 180_000)
  afterAll(() => directory.stop())

  const call = (name: string, args: Record<string, string | number>, key: string) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({ manifest, connections: { acme: at(directory.url) }, secrets: none })
      return yield* catalog[name]!.impl(args, { runId: "r", tenant: "acme", idempotencyKey: key })
    })))

  it("reads a traveller", async () => {
    const found = await call("directory.findTraveller", { name: "ana" }, "r:0:find")
    expect(String(found["text"])).toContain("Auckland")
  })

  it("records a repeated call once, and two keys twice", async () => {
    const trip = { traveller: "Ana", flight_id: "FL-1", price: 212 }
    const first = await call("trips.register", trip, "r:1:trips.register")
    const again = await call("trips.register", trip, "r:1:trips.register")
    expect(again).toEqual(first)
    expect(await directory.trips()).toEqual(["Ana|FL-1|212"])
    await call("trips.register", { ...trip, traveller: "Ben", request_id: "r:1:trips.register" }, "r:2:trips.register")
    // The model's own `request_id` did not stand in for the platform's key.
    expect(await directory.trips()).toEqual(["Ana|FL-1|212", "Ben|FL-1|212"])
  })

  it("registers as a write tool that needs no special care", async () => {
    const catalog = await Effect.runPromise(Effect.scoped(
      mcpCatalog({ manifest, connections: { acme: at(directory.url) }, secrets: none })
    ))
    expect(catalog["trips.register"]!.descriptor).toMatchObject({
      sideEffect: "write",
      idempotent: true,
      amountField: "price"
    })
    expect(Object.keys(catalog["trips.register"]!.descriptor.parameters)).not.toContain("request_id")
  })
})
