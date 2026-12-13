import { Effect, Layer, Schema } from "effect"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ModelFailed,
  ModelGateway,
  type ModelGatewayService,
  type ModelRequest,
  type ModelResponse,
  requestKey
} from "./model"

// Record and replay of model calls, so CI is deterministic and needs no API key.
//   live    call the model
//   record  call the model and store each response under the request's hash
//   replay  answer only from stored responses; a request nobody recorded fails (non-retryable)
// Fixtures hold the full prompt, so they can contain data from tools: record against synthetic data only.

export type GatewayMode = "live" | "record" | "replay"

const FixtureSchema = Schema.Struct({
  request: Schema.Unknown,
  response: Schema.Struct({
    call: Schema.optional(Schema.Struct({ name: Schema.String, input: Schema.Record(Schema.String, Schema.Unknown) })),
    text: Schema.String,
    stop: Schema.Literals(["tool_call", "end", "max_tokens", "refusal"]),
    usage: Schema.Struct({ inputTokens: Schema.Number, outputTokens: Schema.Number })
  })
})

const fail = (cause: unknown) => new ModelFailed({ cause, retryable: false })
const fileOf = (dir: string, req: ModelRequest) => join(dir, `${requestKey(req)}.json`)

export const replayGateway = (dir: string): ModelGatewayService => ({
  complete: (req) => Effect.gen(function*() {
    const file = fileOf(dir, req)
    const text = yield* Effect.tryPromise({
      try: () => readFile(file, "utf8"),
      catch: () => fail(`no recording for request ${requestKey(req)} in ${dir}; re-record with MODEL_MODE=record`)
    })
    const fixture = yield* Schema.decodeUnknownEffect(FixtureSchema)(JSON.parse(text)).pipe(Effect.mapError(fail))
    return fixture.response as ModelResponse
  })
})

export const recordingGateway = (inner: ModelGatewayService, dir: string): ModelGatewayService => ({
  complete: (req, credential) => Effect.gen(function*() {
    const response = yield* inner.complete(req, credential)
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dir, { recursive: true })
        await writeFile(fileOf(dir, req), JSON.stringify({ request: req, response }, null, 2) + "\n")
      },
      catch: fail
    })
    return response
  })
})

/** Picks the gateway for a mode. `live` is needed for live and record; replay never touches it. */
export const gatewayFor = (mode: GatewayMode, dir: string, live?: ModelGatewayService): ModelGatewayService => {
  if (mode === "replay") return replayGateway(dir)
  if (!live) throw new Error(`MODEL_MODE=${mode} needs a live model gateway (set ANTHROPIC_API_KEY or sign in)`)
  return mode === "record" ? recordingGateway(live, dir) : live
}

export const gatewayLayer = (mode: GatewayMode, dir: string, live?: ModelGatewayService) =>
  Layer.sync(ModelGateway, () => gatewayFor(mode, dir, live))

/** A model stand-in for tests: a function from request to response. `n` counts calls, from 0. */
export const scriptedGateway = (f: (req: ModelRequest, n: number) => ModelResponse): ModelGatewayService => {
  let n = 0
  return { complete: (req) => Effect.sync(() => f(req, n++)) }
}

export const toolCall = (
  name: string,
  input: Record<string, unknown>,
  usage = { inputTokens: 100, outputTokens: 20 }
): ModelResponse => ({ call: { name, input }, text: "", stop: "tool_call", usage })
