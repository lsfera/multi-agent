import { Context, Data, Effect, type Redacted } from "effect"
import { createHash } from "node:crypto"

// The model gateway port. Provider-neutral: a request is one prompt plus the tools the model may call, a response
// is at most one tool call. Adapters (Anthropic, a recorder, a replayer, a scripted test model) implement it.

export type Effort = "low" | "medium" | "high" | "xhigh" | "max"

export interface ModelTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface ModelRequest {
  /** Routing hint for `routingGateway`; adapters for one provider ignore it. Part of the recording key. */
  provider?: string
  model: string
  system: string
  user: string
  tools: ReadonlyArray<ModelTool>
  maxTokens: number
  effort?: Effort
}

export interface ModelResponse {
  /** The tool the model chose, if any. At most one: the gateway asks for sequential calls. */
  call?: { name: string; input: Record<string, unknown> }
  text: string
  stop: "tool_call" | "end" | "max_tokens" | "refusal"
  usage: { inputTokens: number; outputTokens: number }
}

/** `retryable` is true for rate limits, overload and network errors; false for bad requests, auth and missing fixtures. */
export class ModelFailed
  extends Data.TaggedError("ModelFailed")<{ readonly cause: unknown; readonly retryable: boolean }>
{}

/** Which key pays for a call. Kept out of the request, so it never reaches recordings, hashes or logs. */
export interface Credential {
  apiKey: Redacted.Redacted<string>
}

export class ModelGateway extends Context.Service<ModelGateway, ModelGatewayService>()("arc/ModelGateway") {}
export interface ModelGatewayService {
  complete(req: ModelRequest, credential?: Credential): Effect.Effect<ModelResponse, ModelFailed>
}

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ?
    v.map(sortKeys)
    : v !== null && typeof v === "object"
    ? Object.fromEntries(
      Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sortKeys(x)])
    )
    : v

/** Stable identity of a request: the key recordings are stored under. Any change to prompt, tools or model changes it. */
export const requestKey = (req: ModelRequest): string =>
  createHash("sha256").update(JSON.stringify(sortKeys(req))).digest("hex").slice(0, 32)

/** Serves each request from the gateway named by its provider, or the default. An unknown provider fails closed (non-retryable). */
export const routingGateway = (
  defaultProvider: string,
  providers: Readonly<Record<string, ModelGatewayService>>
): ModelGatewayService => ({
  complete: (req, credential) => {
    const name = req.provider ?? defaultProvider
    const gw = providers[name]
    return gw
      ? gw.complete(req, credential)
      : Effect.fail(new ModelFailed({ cause: `no model provider named ${name}`, retryable: false }))
  }
})
