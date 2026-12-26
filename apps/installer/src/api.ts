import type { SecretStore } from "@agent-platform/arc-config"
import { Data, Effect, Schema } from "effect"

// What the installer says to the control API, and asks it.

export class ApiFailed extends Data.TaggedError("ApiFailed")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/** Whom the installer works for: one tenant with a credential of its own, or, in development, all of them with one. */
export interface Account {
  readonly tenant?: string | undefined
  readonly apiUrl: string
  readonly token: string
  readonly secrets: SecretStore
}

/** A question, or with a body something to say. */
export const api = (a: Account, path: string, body?: unknown) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetch(`${a.apiUrl}/installer${path}`, {
        signal,
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "x-installer-token": a.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (e) => new ApiFailed({ reason: e instanceof Error ? e.message : "control api unreachable" })
  }).pipe(
    // An API that takes calls and answers none is as good as one that is down: the next round asks again.
    Effect.timeout("10 seconds"),
    Effect.catchTag("TimeoutError", () => Effect.fail(new ApiFailed({ reason: "the control api did not answer" })))
  )

/** The same, for an answer of this shape. */
export const ask = <S extends Schema.Decoder<unknown>>(a: Account, path: string, shape: S, body?: unknown) =>
  Effect.flatMap(
    api(a, path, body),
    (raw) =>
      Schema.decodeUnknownEffect(shape)(raw).pipe(
        Effect.mapError(() => new ApiFailed({ reason: "unexpected answer from the control api" }))
      )
  )
