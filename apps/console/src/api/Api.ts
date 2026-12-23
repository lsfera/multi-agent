import { Context, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

/** A call to the control API that did not give what was asked: refused, missing, or an answer of the wrong shape. */
export class ApiFailure extends Schema.TaggedError<ApiFailure>()("ApiFailure", {
  status: Schema.Number,
  message: Schema.String
}) {}

/** The person's bearer token, kept for the browser tab (session storage) and followed by the live updates. */
export class Token extends Context.Service<Token, {
  readonly get: Effect.Effect<Option.Option<string>>
  readonly set: (token: Option.Option<string>) => Effect.Effect<void>
  readonly changes: Stream.Stream<Option.Option<string>>
}>()("console/Token") {
  /** Reads and writes session storage, so a reload keeps the person signed in and a new tab does not. */
  static readonly layerSession = Layer.effect(
    Token,
    Effect.gen(function*() {
      const ref = yield* SubscriptionRef.make(Option.fromNullishOr(sessionStorage.getItem("token")))
      return Token.of({
        get: SubscriptionRef.get(ref),
        set: (token) =>
          Effect.sync(() =>
            Option.match(token, {
              onNone: () => sessionStorage.removeItem("token"),
              onSome: (t) => sessionStorage.setItem("token", t)
            })
          ).pipe(Effect.andThen(SubscriptionRef.set(ref, token))),
        changes: SubscriptionRef.changes(ref)
      })
    })
  )

  /** For tests: a token held in memory. */
  static readonly layerMemory = (initial?: string) =>
    Layer.effect(
      Token,
      Effect.gen(function*() {
        const ref = yield* SubscriptionRef.make(Option.fromNullishOr(initial))
        return Token.of({
          get: SubscriptionRef.get(ref),
          set: (token) => SubscriptionRef.set(ref, token),
          changes: SubscriptionRef.changes(ref)
        })
      })
    )
}

type Method = "GET" | "POST" | "PUT" | "DELETE"

/**
 * Every call to the control API. Each answer is decoded against its schema: there is no way to take one unchecked,
 * and one that does not fit is a failure like any other, never half-used data.
 */
export class Api extends Context.Service<Api, {
  readonly call: <S extends Schema.Decoder<unknown>>(
    method: Method,
    path: string,
    schema: S,
    body?: unknown
  ) => Effect.Effect<S["Type"], ApiFailure>
}>()("console/Api") {
  static readonly layer = Layer.effect(
    Api,
    Effect.gen(function*() {
      const client = yield* HttpClient.HttpClient
      const token = yield* Token
      const call = <S extends Schema.Decoder<unknown>>(method: Method, path: string, schema: S, body?: unknown) =>
        Effect.gen(function*() {
          const bearer = yield* token.get
          let request = HttpClientRequest.make(method)(path).pipe(
            HttpClientRequest.setHeader("content-type", "application/json")
          )
          if (Option.isSome(bearer)) request = HttpClientRequest.bearerToken(request, bearer.value)
          // A file goes as it is; everything else is JSON.
          if (body instanceof Uint8Array) request = HttpClientRequest.bodyUint8Array(request, body, "application/zip")
          else if (body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, body)
          const response = yield* client.execute(request).pipe(
            Effect.mapError((e) =>
              new ApiFailure({ status: 0, message: `The control API cannot be reached: ${e.message}` })
            )
          )
          const json: unknown = yield* response.json.pipe(Effect.orElseSucceed(() => undefined))
          if (response.status < 200 || response.status >= 300) {
            const said = typeof json === "object" && json !== null && "error" in json && typeof json.error === "string"
              ? json.error
              : `HTTP ${response.status}`
            return yield* new ApiFailure({ status: response.status, message: said })
          }
          return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
            // The issue goes to the browser's console, for whoever looks into it; the page says it in words.
            Effect.tapError((issue) => Effect.logError(`${method} ${path}: unexpected answer`, String(issue))),
            Effect.mapError(() =>
              new ApiFailure({ status: 502, message: "The server's answer was not in the expected shape" })
            )
          )
        })
      return Api.of({ call })
    })
  )
}
