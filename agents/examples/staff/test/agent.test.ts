// The staff agent as the generic worker serves it, without Temporal or a database: its spec file against the
// shipped source. The worker serving it for real is in apps/worker (a real Postgres, a login per job).
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalog, dbCatalogRoot, loadSource } from "@agent-platform/arc-db"
import { compileSpec, decodeSpec } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import raw from "../../../../tenants/acme/agents/staff-assistant.spec.json" with { type: "json" }

const compiled = Effect.gen(function*() {
  const source = yield* loadSource(dbCatalogRoot, "shop")
  const catalog = dbCatalog({ source, secrets: staticSecrets({}), loginFor: () => Effect.succeed(undefined) })
  return yield* compileSpec(yield* decodeSpec(raw), catalog)
})

describe("the staff assistant", () => {
  it("only reads, and takes what it may see from the source, not from its spec", async () => {
    const { declaration } = await Effect.runPromise(compiled)
    expect(declaration.tools.every((t) => t.sideEffect === "read")).toBe(true)
    expect(declaration.tools.find((t) => t.name === "shop.refunds")?.classification).toBe("confidential")
  })

  it("cannot read anything without a login", async () => {
    const { impls } = await Effect.runPromise(compiled)
    const error = await Effect.runPromise(Effect.flip(
      impls["shop.open_tickets"]!({ customerId: "C-1" }, { runId: "r", tenant: "acme", idempotencyKey: "k" })
    ))
    expect(error.cause).toBe("no_login")
  })
})
