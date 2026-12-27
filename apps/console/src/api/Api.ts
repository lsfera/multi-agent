import { Context, Effect, Layer, Option, Schedule, Schema, Stream, SubscriptionRef } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

/** A call to the control API that did not give what was asked: refused, missing, or an answer of the wrong shape. */
export class ApiFailure extends Schema.TaggedError<ApiFailure>()("ApiFailure", {
  status: Schema.Number,
  message: Schema.String,
  /** The platform cannot answer now, and may in a moment. Whether a change was made is then not known. */
  away: Schema.optional(Schema.Boolean)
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

/** What is said by a gateway with no API behind it, and by an API whose database or Temporal does not answer. */
const AWAY: ReadonlySet<number> = new Set([502, 503, 504])
const away = (method: Method, status: number) =>
  new ApiFailure({
    status,
    away: true,
    message: method === "GET"
      ? "The platform is not answering."
      : "The platform did not answer. Look whether this was done before you do it again."
  })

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
  /**
   * Reads, and while the platform does not answer goes on asking: what a page showed before stays there meanwhile. A
   * change is never asked for twice like this, as it may have been made.
   */
  readonly read: <S extends Schema.Decoder<unknown>>(path: string, schema: S) => Effect.Effect<S["Type"], ApiFailure>
  /** Whether a read waits for the platform to answer. */
  readonly away: Stream.Stream<boolean>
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
          const response = yield* client.execute(request).pipe(Effect.mapError(() => away(method, 0)))
          if (AWAY.has(response.status)) return yield* away(method, response.status)
          const json: unknown = yield* response.json.pipe(Effect.orElseSucceed(() => undefined))
          if (response.status < 200 || response.status >= 300) {
            const said = typeof json === "object" && json !== null && "error" in json && typeof json.error === "string"
              ? json.error
              : `HTTP ${response.status}`
            return yield* new ApiFailure({
              status: response.status,
              message: response.status === 500
                ? "Something went wrong in the platform. If it does so again, tell whoever runs it."
                : said
            })
          }
          return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
            // The issue goes to the browser's console, for whoever looks into it; the page says it in words.
            Effect.tapError((issue) => Effect.logError(`${method} ${path}: unexpected answer`, String(issue))),
            Effect.mapError(() =>
              new ApiFailure({ status: 502, message: "The server's answer was not in the expected shape" })
            )
          )
        })
      const waiting = yield* SubscriptionRef.make(0)
      const read = <S extends Schema.Decoder<unknown>>(path: string, schema: S) => {
        const once = call("GET", path, schema)
        const isAway = (e: ApiFailure) => e.away === true
        return once.pipe(
          // A machine that stops, or one request that was cut: over before anyone needs to be told.
          Effect.retry({ while: isAway, times: 1, schedule: Schedule.spaced("1 second") }),
          Effect.catchIf(isAway, () =>
            Effect.acquireUseRelease(
              SubscriptionRef.update(waiting, (n) => n + 1),
              () => Effect.retry(once, { while: isAway, schedule: Schedule.spaced("3 seconds") }),
              () => SubscriptionRef.update(waiting, (n) => n - 1)
            ))
        )
      }
      return Api.of({
        call,
        read,
        away: SubscriptionRef.changes(waiting).pipe(Stream.map((n) => n > 0), Stream.changes)
      })
    })
  )
}
