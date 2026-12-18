import { ModelResponseSchema } from "@agent-platform/contracts"
import { Effect, Layer, Schema } from "effect"
import { appendFileSync } from "node:fs"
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
  response: ModelResponseSchema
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
    return fixture.response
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

/**
 * A model stand-in for tests: a function from request to response. `n` counts calls, from 0.
 * With TOKEN_PROFILE_FILE set (an absolute path: tests run in their own package's folder), each request is also appended to that file as a line of JSON, for `pnpm --filter @agent-platform/arc-llm token-profile`
 * (docs/harness-efficiency.md, H0). Nothing else changes; without it nothing is written.
 */
export const scriptedGateway = (f: (req: ModelRequest, n: number) => ModelResponse): ModelGatewayService => {
  let n = 0
  return {
    complete: (req) =>
      Effect.sync(() => {
        const file = process.env.TOKEN_PROFILE_FILE
        if (file) appendFileSync(file, JSON.stringify(req) + "\n")
        return f(req, n++)
      })
  }
}

export const toolCall = (
  name: string,
  input: Record<string, unknown>,
  usage = { inputTokens: 100, outputTokens: 20 }
): ModelResponse => ({ call: { name, input }, text: "", stop: "tool_call", usage })
