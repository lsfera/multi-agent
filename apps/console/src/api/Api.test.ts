import { JobsSchema, RunDetailSchema } from "@agent-platform/contracts"
import { Effect, Exit, Layer, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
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
      message: "HTTP 500"
    })
  })
  it("says so when the API cannot be reached", async () => {
    const down = HttpClient.make((request) =>
      Effect.fail(new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: "connection refused" })
      }))
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://control-api.test")))
    expect(failure(await call(Layer.succeed(HttpClient.HttpClient, down), RunsSchema)).status).toBe(0)
  })
})
