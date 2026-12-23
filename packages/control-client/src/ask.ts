import { Effect, Schema } from "effect"
import { ControlApiUnavailable } from "./errors"

/** Where the control API is and what this worker shows it. */
export interface ControlApi {
  readonly apiUrl: string
  readonly ingestToken: string
  readonly fetchImpl?: typeof fetch | undefined
}

/**
 * One question to the control API's internal endpoints: a GET, or a POST when there is a body. One that has not been
 * answered after ten seconds is given up, as if the API were down: without that, an API that takes calls and answers
 * none would hold the worker for minutes.
 */
export const ask = <S extends Schema.ConstraintDecoder<unknown>>(
  { apiUrl, fetchImpl = fetch, ingestToken }: ControlApi,
  path: string,
  answer: S,
  body?: unknown
): Effect.Effect<S["Type"], ControlApiUnavailable> =>
  Effect.tryPromise(async (signal) => {
    const res = await fetchImpl(`${apiUrl}/internal${path}`, {
      signal,
      headers: { "x-ingest-token": ingestToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
    })
    if (!res.ok) throw new Error(`control api returned ${res.status}`)
    return await res.json() as unknown
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.flatMap(Schema.decodeUnknownEffect(answer)),
    Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
  )

/** What one of them has for a tenant. */
export const ofTenant = (path: string, tenant: string) => `${path}?tenant=${encodeURIComponent(tenant)}`
