import type { WriteLedger } from "@agent-platform/arc-mcp"
import { Data, Effect, Schema } from "effect"
import { ask } from "./ask"

const Claim = Schema.Union([
  Schema.Struct({ state: Schema.Literal("claimed") }),
  Schema.Struct({ state: Schema.Literal("done"), result: Schema.Record(Schema.String, Schema.Unknown) }),
  Schema.Struct({ state: Schema.Literal("pending") })
])

class LedgerUnavailable extends Data.TaggedError("LedgerUnavailable") {}

/** The write ledger of a worker: the control API's. Anything short of a valid answer means nothing is sent. */
export const controlApiLedger = (apiUrl: string, ingestToken: string, fetchImpl?: typeof fetch): WriteLedger => {
  const post = <S extends Schema.ConstraintDecoder<unknown>>(path: string, body: unknown, answer: S) =>
    Effect.mapError(
      ask({ apiUrl, ingestToken, fetchImpl }, `/writes/${path}`, answer, body),
      () => new LedgerUnavailable()
    )
  return {
    claim: (w) => post("claim", w, Claim),
    done: (w) => Effect.asVoid(post("done", w, Schema.Unknown))
  }
}
