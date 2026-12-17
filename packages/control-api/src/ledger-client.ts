import type { WriteLedger } from "@agent-platform/arc-mcp"
import { Data, Effect, Schema } from "effect"

const Claim = Schema.Union([
  Schema.Struct({ state: Schema.Literal("claimed") }),
  Schema.Struct({ state: Schema.Literal("done"), result: Schema.Record(Schema.String, Schema.Unknown) }),
  Schema.Struct({ state: Schema.Literal("pending") })
])

class LedgerUnavailable extends Data.TaggedError("LedgerUnavailable") {}

/** The write ledger of a worker: the control API's. Anything short of a valid answer means nothing is sent. */
export const controlApiLedger = (apiUrl: string, ingestToken: string, fetchImpl: typeof fetch = fetch): WriteLedger => {
  const post = (path: string, body: unknown) =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchImpl(`${apiUrl}/internal/writes/${path}`, {
          method: "POST",
          signal,
          headers: { "x-ingest-token": ingestToken, "content-type": "application/json" },
          body: JSON.stringify(body)
        })
        if (!res.ok) throw new Error(`control api returned ${res.status}`)
        return await res.json() as unknown
      },
      catch: () => new LedgerUnavailable()
    })
  return {
    claim: (w) => Effect.flatMap(post("claim", w), Schema.decodeUnknownEffect(Claim)),
    done: (w) => Effect.asVoid(post("done", w))
  }
}
