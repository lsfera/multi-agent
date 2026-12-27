import { JobsSchema, RunDetailSchema } from "@agent-platform/contracts"
import { Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { Api, ApiFailure, Token } from "./Api"
import { RunsSchema } from "./queries"

const run = {
  id: "r1",
  tenant: "t",
  agentId: "a",
  status: "running",
  startedAt: "2026-01-01T00:00:00.000Z",
  requester: "u",
  summary: {}
}

/** The control API as one answer, and what it was asked. */
const answering = (status: number, body: unknown) => {
  const asked: Array<HttpClientRequest.HttpClientRequest> = []
  const client = HttpClient.make((request) => {
    asked.push(request)
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })))
  }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://control-api.test")))
  return { asked, layer: Layer.succeed(HttpClient.HttpClient, client) }
}

const call = <S extends Schema.Decoder<unknown>>(
  layer: Layer.Layer<HttpClient.HttpClient>,
  schema: S,
  token?: string,
  body?: unknown
) =>
  Effect.runPromiseExit(
    Effect.flatMap(
      Effect.service(Api),
      (api) => api.call(body === undefined ? "GET" : "POST", "/api/runs", schema, body)
    ).pipe(
      Effect.provide(Api.layer.pipe(Layer.provide(Layer.mergeAll(layer, Token.layerMemory(token)))))
    )
  )

const failure = (exit: Exit.Exit<unknown, ApiFailure>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure")
  const error = exit.cause.reasons.find((r) => r._tag === "Fail")
  if (error === undefined) throw new Error("expected an ApiFailure")
  return error.error
}

describe("Api.call", () => {
  it("decodes an answer that fits, and sends the person's token", async () => {
    const { asked, layer } = answering(200, [run])
    const exit = await call(layer, RunsSchema, "token-1")
    expect(Exit.isSuccess(exit) && exit.value).toEqual([run])
    expect(asked[0]?.headers["authorization"]).toBe("Bearer token-1")
  })
  it("sends a file as it is and anything else as JSON", async () => {
    const { asked, layer } = answering(200, [])
    await call(layer, RunsSchema, "t", new Uint8Array([80, 75, 3, 4]))
    await call(layer, RunsSchema, "t", { a: 1 })
    const [file, json] = asked.map((r) => r.body)
    expect(file).toMatchObject({ _tag: "Uint8Array", contentType: "application/zip" })
    expect(file?._tag === "Uint8Array" && [...file.body]).toEqual([80, 75, 3, 4])
    expect(json?._tag === "Uint8Array" && new TextDecoder().decode(json.body)).toBe("{\"a\":1}")
    expect(asked[1]?.headers["content-type"]).toBe("application/json")
  })
  it("refuses an answer that does not fit, as a failure like any other", async () => {
    for (const [schema, body] of [[RunsSchema, [{ ...run, status: "bogus" }]], [JobsSchema, [{ id: "j" }]]] as const) {
      const f = failure(await call(answering(200, body).layer, schema))
      expect(f).toBeInstanceOf(ApiFailure)
      expect(f).toMatchObject({ status: 502, message: "The server's answer was not in the expected shape" })
    }
    const detail = { run, audit: [], events: [{ kind: "nope" }], approvals: [], canKill: false, trace: { id: "t" } }
    expect(failure(await call(answering(200, detail).layer, RunDetailSchema)).status).toBe(502)
  })
  it("says what the API said when it refused", async () => {
    expect(failure(await call(answering(403, { error: "not allowed" }).layer, RunsSchema))).toMatchObject({
      status: 403,
      message: "not allowed"
    })
    expect(failure(await call(answering(500, "oops").layer, RunsSchema))).toMatchObject({
      status: 500,
      message: "Something went wrong in the platform. If it does so again, tell whoever runs it."
    })
  })
  it("does not know whether a change was made that got no answer, and does not ask for it again", async () => {
    for (const status of [502, 503, 504]) {
      const { asked, layer } = answering(status, { error: "temporarily unavailable" })
      expect(failure(await call(layer, RunsSchema, "t", { approved: true }))).toMatchObject({
        status,
        away: true,
        message: "The platform did not answer. Look whether this was done before you do it again."
      })
      expect(asked).toHaveLength(1)
    }
  })
  it("says so when the API cannot be reached", async () => {
    const down = HttpClient.make((request) =>
      Effect.fail(new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: "connection refused" })
      }))
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://control-api.test")))
    expect(failure(await call(Layer.succeed(HttpClient.HttpClient, down), RunsSchema))).toMatchObject({
      status: 0,
      away: true
    })
  })
})

describe("Api.read", () => {
  /** A read of an API that gives these answers, one after another and then the last for ever, on a clock of the test's. */
  const reading = <A>(
    statuses: ReadonlyArray<number>,
    then: (t: {
      readonly asked: () => number
      readonly said: ReadonlyArray<boolean>
      readonly fiber: Fiber.Fiber<ReadonlyArray<unknown>, ApiFailure>
    }) => Effect.Effect<A, unknown>
  ) => {
    let asked = 0
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const status = statuses[Math.min(asked++, statuses.length - 1)]!
        const body = status === 200 ? [run] : { error: "temporarily unavailable" }
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status }))
      })
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://control-api.test")))
    return Effect.runPromise(
      Effect.gen(function*() {
        const api = yield* Api
        const said: Array<boolean> = []
        yield* api.away.pipe(Stream.runForEach((away) => Effect.sync(() => said.push(away))), Effect.forkScoped)
        const fiber = yield* Effect.forkScoped(api.read("/api/runs", RunsSchema))
        return yield* then({ asked: () => asked, said, fiber })
      }).pipe(
        Effect.scoped,
        Effect.provide(Api.layer.pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, client), Token.layerMemory())),
          Layer.provideMerge(TestClock.layer())
        ))
      )
    )
  }

  it("asks again until there is an answer, and says meanwhile that there is none", async () => {
    await reading([503, 502, 504, 503, 200], ({ asked, fiber, said }) =>
      Effect.gen(function*() {
        yield* TestClock.adjust("999 millis")
        expect([asked(), said]).toEqual([1, [false]])
        yield* TestClock.adjust("1 millis")
        expect([asked(), said]).toEqual([3, [false, true]])
        yield* TestClock.adjust("3 seconds")
        expect(asked()).toBe(4)
        yield* TestClock.adjust("3 seconds")
        expect(yield* Fiber.join(fiber)).toEqual([run])
        expect([asked(), said]).toEqual([5, [false, true, false]])
      }))
  })
  it("says nothing of an outage that is over at the second try", async () => {
    await reading([503, 200], ({ fiber, said }) =>
      Effect.gen(function*() {
        yield* TestClock.adjust("1 second")
        expect(yield* Fiber.join(fiber)).toEqual([run])
        expect(said).toEqual([false])
      }))
  })
  it("gives up at once when it is refused, and when nobody wants the answer any more", async () => {
    await reading([503, 503, 403], ({ fiber, said }) =>
      Effect.gen(function*() {
        yield* TestClock.adjust("1 second")
        expect(yield* Effect.flip(Fiber.join(fiber))).toMatchObject({ status: 403 })
        expect(said).toEqual([false, true, false])
      }))
    await reading([503], ({ asked, fiber, said }) =>
      Effect.gen(function*() {
        yield* TestClock.adjust("1 second")
        yield* Fiber.interrupt(fiber)
        const before = asked()
        yield* TestClock.adjust("1 minute")
        expect([asked(), said]).toEqual([before, [false, true, false]])
      }))
  })
})
