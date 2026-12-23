import { staticSecrets } from "@agent-platform/arc-config"
import {
  AgentRegistry,
  CedarPolicyLive,
  core,
  fixedLimits,
  type Limits,
  type Policy,
  type Recorder,
  RecordNone,
  Registry,
  ServedTenant
} from "@agent-platform/arc-runtime"
import { startPostgres } from "@agent-platform/testing"
import { Effect, Layer, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { dbCatalog, dbCatalogRoot, decodeRows, isSecureConnection, loadSource, SourceSchema } from "../src"

const load = () => Effect.runPromise(loadSource(dbCatalogRoot, "shop"))
const ctx = { runId: "r", tenant: "acme", idempotencyKey: "k" }
const codeOf = <A>(effect: Effect.Effect<A, { cause: unknown }>) =>
  Effect.runPromise(effect.pipe(Effect.map(() => "succeeded" as unknown), Effect.catch((e) => Effect.succeed(e.cause))))

describe("the shipped source", () => {
  it("loads, and every tool only reads", async () => {
    const catalog = dbCatalog({ source: await load(), loginFor: () => Effect.succeed("x"), secrets: staticSecrets({}) })
    expect(Object.keys(catalog)).toContain("shop.refunds")
    expect(Object.values(catalog).every((t) => t.descriptor.sideEffect === "read")).toBe(true)
  })

  it("refuses a path as an id and fields it does not know", async () => {
    expect(await Effect.runPromise(Effect.flip(loadSource(dbCatalogRoot, "../policy")))).toMatchObject({
      reason: "not a data source id"
    })
    const source = await load()
    const decode = Schema.decodeUnknownExit(SourceSchema)
    expect(decode({ ...source, queries: [] })._tag).toBe("Failure")
  })
})

describe("a call without a usable login", () => {
  const attempt = async (login: string | undefined, secrets: Record<string, string[]>) => {
    const catalog = dbCatalog({
      source: await load(),
      loginFor: () => Effect.succeed(login),
      secrets: staticSecrets(secrets)
    })
    return codeOf(catalog["shop.open_tickets"]!.impl({ customerId: "C-1" }, ctx))
  }

  it("fails closed", async () => {
    expect(await attempt(undefined, {})).toBe("no_login")
    expect(await attempt("db-acme-staff", {})).toBe("no_login")
    expect(await attempt("db-acme-staff", { "db-acme-staff": ["postgres://u:p@db.internal/shop"] })).toBe(
      "insecure_connection"
    )
  })

  it("when the control API cannot be asked", async () => {
    const catalog = dbCatalog({
      source: await load(),
      loginFor: () => Effect.fail("down"),
      secrets: staticSecrets({})
    })
    expect(await codeOf(catalog["shop.open_tickets"]!.impl({ customerId: "C-1" }, ctx))).toBe("login_unavailable")
  })

  it("accepts only verified TLS", () => {
    expect(isSecureConnection("postgres://u:p@db.internal/shop?sslmode=verify-full")).toBe(true)
    for (const url of ["postgres://db/shop?sslmode=require", "postgres://db/shop?sslmode=verify-full&ssl=false", "x"]) {
      expect(isSecureConnection(url)).toBe(false)
    }
  })
})

describe("rows", () => {
  const result = { key: "rows", fields: { id: { type: "string" as const } } }

  it("keeps declared columns only and says when it cut", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `${i}`, secretColumn: "x" }))
    const out = await Effect.runPromise(decodeRows(result, rows))
    expect((out.rows as unknown[]).length).toBe(50)
    expect(out.truncated).toBe(true)
    expect(JSON.stringify(out)).not.toContain("secretColumn")
  })

  it("fails on another type or too much", async () => {
    expect(await Effect.runPromise(Effect.flip(decodeRows(result, [{ id: 7 }])))).toBe("bad_result")
    expect(await Effect.runPromise(Effect.flip(decodeRows(result, [{ id: "x".repeat(40_000) }])))).toBe("too_large")
  })
})

// Against a real server seeded as in docs/database.md. The two connection strings are the ones a worker would have.
describe("the seeded shop database", () => {
  let server: Awaited<ReturnType<typeof startPostgres>>
  beforeAll(async () => {
    server = await startPostgres()
    await server.psql(await readFile(new URL("../../../db-catalog/shop/seed.sql", import.meta.url), "utf8"), {
      SHOP_STAFF_PASSWORD: "dev-shop-staff",
      SHOP_BILLING_PASSWORD: "dev-shop-billing"
    })
  }, 120_000)
  afterAll(() => server.stop())
  const secrets = () =>
    staticSecrets({
      "db-acme-staff": [server.url("shop", "shop_staff", "dev-shop-staff")],
      "db-acme-billing": [server.url("shop", "shop_billing", "dev-shop-billing")]
    })
  // What the control API answers: the billing job has its own login, everything else the shared one.
  const loginFor = (q: { jobId?: string | undefined }) =>
    Effect.succeed(q.jobId === "refund-review" ? "db-acme-billing" : "db-acme-staff")
  const call = async (tool: string, args: Record<string, string>, jobId?: string) => {
    const catalog = dbCatalog({ source: await load(), loginFor, secrets: secrets(), allowPlaintext: true })
    const out = catalog[tool]!.impl(args, { ...ctx, ...(jobId ? { jobId } : {}) })
    return Effect.runPromise(out.pipe(Effect.catch((e) => Effect.succeed({ failed: e.cause }))))
  }

  it("answers staff questions with the content", async () => {
    expect(await call("shop.find_customer", { text: "ada" })).toEqual({
      customers: [{ customerId: "C-1", name: "Ada Rossi", email: "ada.rossi@example.com", plan: "enterprise" }]
    })
    const orders = await call("shop.customer_orders", { customerId: "C-1" })
    expect((orders as { orders: unknown[] }).orders).toHaveLength(3)
    expect(await call("shop.open_tickets", { customerId: "C-2" })).toMatchObject({
      tickets: [{ ticketId: "T-3", subject: "Card declined" }]
    })
  })

  it("treats an argument as data, not as SQL", async () => {
    expect(await call("shop.open_tickets", { customerId: "C-1' OR '1'='1" })).toEqual({ tickets: [] })
    expect(await call("shop.find_customer", { text: "%%%" })).toEqual({ customers: [] })
  })

  it("passes nothing for an optional argument left out, also when every object has something of that name", async () => {
    const source = await load()
    const query = {
      ...source.queries[0]!,
      name: "shop.by_team",
      parameters: { constructor: { type: "string" as const, required: false } },
      summaryFields: [],
      args: ["constructor"],
      sql: `SELECT coalesce($1::text, 'nothing') AS "team"`,
      result: { key: "teams", fields: { team: { type: "string" as const } } }
    }
    const catalog = dbCatalog({
      source: { ...source, queries: [query] },
      loginFor,
      secrets: secrets(),
      allowPlaintext: true
    })
    expect(await Effect.runPromise(catalog["shop.by_team"]!.impl({}, ctx))).toEqual({ teams: [{ team: "nothing" }] })
  })

  it("shows each job what its login may see", async () => {
    expect(await call("shop.refunds", { customerId: "C-1" })).toEqual({ failed: "not_permitted" })
    expect(await call("shop.refunds", { customerId: "C-1" }, "refund-review")).toMatchObject({
      refunds: [{ refundId: "R-1", orderId: "O-101", amount: 4800 }]
    })
  })

  it("passes policy through the runtime, with the job id reaching the tool", async () => {
    const catalog = dbCatalog({ source: await load(), loginFor, secrets: secrets(), allowPlaintext: true })
    const tool = catalog["shop.refunds"]!
    const registry = new AgentRegistry().register(
      {
        id: "staff-agent",
        name: "staff",
        description: "",
        riskTier: "standard",
        tools: [tool.descriptor],
        limits: { maxSteps: 2, approvalTimeoutMs: 1000 }
      },
      { "shop.refunds": tool.impl }
    )
    const attempt: Effect.Effect<
      Record<string, unknown>,
      unknown,
      Registry | Policy | Limits | ServedTenant | Recorder
    > = core
      .callTool({
        agentId: "staff-agent",
        tool: "shop.refunds",
        args: { customerId: "C-1" },
        runId: "r",
        tenant: "acme",
        idempotencyKey: "r:0:shop.refunds",
        jobId: "refund-review",
        approved: false,
        budgetRemainingPct: 100
      })
    const out = await Effect.runPromise(
      attempt.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Registry, registry),
            Layer.succeed(ServedTenant, { id: "acme" }),
            CedarPolicyLive,
            fixedLimits(1000),
            RecordNone
          )
        )
      )
    )
    expect(out.refunds).toHaveLength(1)
  })
})
