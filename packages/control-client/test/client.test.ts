import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import {
  controlApiLedger,
  ControlApiUnavailable,
  fetchBinding,
  fetchGrants,
  fetchLimits,
  httpReporter,
  postAgentRegistration
} from "../src/index"

type Call = { url: string; init: RequestInit }
const answering = (status: number, body: unknown = {}) => {
  const calls: Call[] = []
  const fetchImpl = (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return Promise.resolve(new Response(JSON.stringify(body), { status }))
  }
  return { calls, fetchImpl: fetchImpl as typeof fetch }
}

describe("what a worker reports", () => {
  it("goes to the internal endpoints with the tenant's token, and a refusal is an error", async () => {
    const ok = answering(200)
    const report = httpReporter("http://api", "tok", ok.fetchImpl)
    await report.audit({ runId: "r-1", step: "tool:x", outcome: "ok" })
    expect(ok.calls[0]!.url).toBe("http://api/internal/audit")
    expect((ok.calls[0]!.init.headers as Record<string, string>)["x-ingest-token"]).toBe("tok")
    expect(JSON.parse(ok.calls[0]!.init.body as string)).toMatchObject({ runId: "r-1", step: "tool:x" })

    const refused = answering(403)
    await expect(httpReporter("http://api", "tok", refused.fetchImpl).event({ id: "e" } as never)).rejects.toThrow(
      "ingest /events failed: 403"
    )
  })

  it("gives up on an API that does not answer in time", async () => {
    const hang =
      ((_: string, init: RequestInit) =>
        new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as never
    await expect(httpReporter("http://api", "tok", hang, 20).audit({ runId: "r", step: "s", outcome: "o" })).rejects
      .toThrow()
  })

  it("registers an agent, and says when it is refused", async () => {
    const refused = answering(500)
    await expect(postAgentRegistration("http://api", "tok", {} as never, refused.fetchImpl)).rejects.toThrow(
      "agent registration failed: 500"
    )
  })
})

describe("what a worker asks", () => {
  it("is the secret name the API gives for a slot", async () => {
    const api = answering(200, { secret: "db-acme", level: "tenant" })
    expect(
      await Effect.runPromise(fetchBinding("http://api", "tok", { tenant: "acme", slot: "db.shop.url" }, api.fetchImpl))
    )
      .toBe("db-acme")
    expect(api.calls[0]!.url).toBe("http://api/internal/bindings/resolve")
  })

  it("is given up when the API takes the call and does not answer", async () => {
    let aborted = 0
    const hang =
      ((_: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => {
            aborted++
            reject(new Error("aborted"))
          })
        )) as unknown as typeof fetch
    const write = { tenant: "acme", key: "k", runId: "r", tool: "t" }
    const failures = await Effect.runPromise(
      Effect.gen(function*() {
        const asked = yield* Effect.forkChild(Effect.all([
          Effect.flip(fetchGrants("http://api", "tok", "acme", hang)),
          Effect.flip(fetchBinding("http://api", "tok", { tenant: "acme", slot: "s" }, hang)),
          Effect.flip(fetchLimits("http://api", "tok", "acme", hang)),
          Effect.flip(controlApiLedger("http://api", "tok", hang).claim(write))
        ], { concurrency: "unbounded" }))
        yield* TestClock.adjust("10 seconds")
        return yield* Fiber.join(asked)
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(failures).toMatchObject([
      { _tag: "ControlApiUnavailable" },
      { _tag: "ControlApiUnavailable" },
      { _tag: "PolicyUnavailable" },
      { _tag: "LedgerUnavailable" }
    ])
    expect(aborted).toBe(4)
  })

  it("fails as ControlApiUnavailable on a refusal or an answer of the wrong shape", async () => {
    for (const api of [answering(500), answering(200, { not: "grants" })]) {
      const failure = await Effect.runPromise(Effect.flip(fetchGrants("http://api", "tok", "acme", api.fetchImpl)))
      expect(failure).toBeInstanceOf(ControlApiUnavailable)
    }
  })
})
