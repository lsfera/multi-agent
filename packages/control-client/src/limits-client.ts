import { Limits, PolicyUnavailable } from "@agent-platform/arc-runtime"
import { AmountCapSchema } from "@agent-platform/contracts"
import { Effect, Layer, Schema } from "effect"

// Both always given: an answer that leaves either out is not one, and denies.
const LimitsAnswer = Schema.Struct({ amountCapped: Schema.Boolean, amountCap: AmountCapSchema })

/**
 * A tenant's limits, read from the control API. Anything short of a valid answer is PolicyUnavailable, which denies:
 * a cap that cannot be read is never taken as none.
 */
export const fetchLimits = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/limits?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new PolicyUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(LimitsAnswer)(raw).pipe(Effect.mapError((cause) => new PolicyUnavailable({ cause })))
    )
  )

/**
 * The Limits a worker checks calls against: read at every policy check, so a cap a tenant admin lowers holds for runs
 * already under way, from their next call.
 */
export const controlApiLimits = (apiUrl: string, ingestToken: string, fetchImpl: typeof fetch = fetch) =>
  Layer.succeed(Limits, {
    amountCap: (tenant) =>
      Effect.map(fetchLimits(apiUrl, ingestToken, tenant, fetchImpl), (l) => ({
        capped: l.amountCapped,
        cap: l.amountCap
      }))
        .pipe(
          Effect.withSpan("limits.read", { attributes: { tenant } })
        )
  })
