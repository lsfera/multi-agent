import {
  chooseOperations,
  decodeIntegration,
  draftTools,
  type InvalidOpenApi,
  readOpenApi,
  shapeTool,
  Slug
} from "@agent-platform/arc-mcp"
import { ClassificationSchema } from "@agent-platform/arc-runtime"
import { Effect, Schema } from "effect"
import { BadRequest } from "./errors"

// An API as it is asked for, by the console's form or by a pack: the OpenAPI document, the operations to offer and what
// is said about each. Drafting it gives the tools that would be saved. Nothing here calls the API or reads a store.

export const invalid = <A, R>(e: Effect.Effect<A, InvalidOpenApi, R>) =>
  Effect.mapError(e, (x) => new BadRequest({ reason: x.reason }))

export const IntegrationRequestSchema = Schema.Struct({
  id: Slug,
  baseUrl: Schema.String,
  document: Schema.Unknown,
  /** The operations to offer, and what the administrator says about each. Everything else is left out. */
  operations: Schema.Array(Schema.Struct({
    id: Schema.String,
    description: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
    classification: ClassificationSchema,
    /** For a write: the parameter holding the money at stake. */
    amountParam: Schema.optional(Schema.String),
    /** The body values offered to the agent, each under a flat name. Absent: the body's top level values. */
    arguments: Schema.optional(
      Schema.Array(Schema.Struct({
        field: Schema.String,
        name: Schema.String,
        description: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(500))),
        required: Schema.optional(Schema.Boolean),
        scale: Schema.optional(Schema.Literals([10, 100, 1000]))
      })).check(Schema.isMaxLength(40))
    ),
    /** Values sent on every call and never offered to the agent. */
    fixed: Schema.optional(
      Schema.Array(Schema.Struct({
        field: Schema.String,
        value: Schema.Union([Schema.String.check(Schema.isMaxLength(2000)), Schema.Number, Schema.Boolean])
      })).check(Schema.isMaxLength(40))
    ),
    /** The fields of the answer the agent is given. */
    keep: Schema.optional(Schema.Array(Schema.String))
  })),
  subscription: Schema.optional(Schema.Struct({
    header: Schema.String,
    secret: Schema.String,
    scheme: Schema.optional(Schema.Literals(["bearer", "basic"]))
  }))
})
export type IntegrationRequest = typeof IntegrationRequestSchema.Type

export const NOT_AN_ADDRESS = "the base URL must be a plain http or https address"

/** The address in one canonical form, so what is checked is what is later called. Credentials in it would be stored. */
export const addressOf = (raw: string) => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined
  if (url.username || url.password || url.search || url.hash) return undefined
  return { base: url.origin + url.pathname.replace(/\/+$/, ""), host: url.hostname }
}

/** The address of a request, or why it cannot be called. */
export const requestAddress = (q: Pick<IntegrationRequest, "baseUrl">) => {
  const address = addressOf(q.baseUrl)
  return address
    ? Effect.succeed(address)
    : Effect.fail(new BadRequest({ reason: NOT_AN_ADDRESS }))
}

/** What saving a request would give: everything that is saved, apart from who saved it and when. */
export const draftRequest = Effect.fnUntraced(function*(q: IntegrationRequest) {
  const { base: baseUrl } = yield* requestAddress(q)
  const api = yield* invalid(readOpenApi(q.document))
  const chosen = yield* invalid(chooseOperations(api, { only: q.operations.map((o) => o.id) }))
  const said = new Map(q.operations.map((o) => [o.id, o]))
  const operations = new Map(api.operations.map((o) => [o.id, o]))
  // Paths, methods and parameters come from the document; the description, the sensitivity, which value is money, what
  // the agent is offered and what is fixed are the administrator's.
  const tools = yield* Effect.forEach(draftTools(q.id, api, chosen), (t) => {
    const choice = said.get(t.operationId)
    const operation = operations.get(t.operationId)
    if (!choice || !operation) return Effect.fail(new BadRequest({ reason: `${t.operationId} was not chosen` }))
    const { amountParam, classification, description } = choice
    const shaped = shapeTool(t, operation, {
      ...(choice.arguments ? { arguments: choice.arguments } : {}),
      ...(choice.fixed ? { fixed: choice.fixed } : {}),
      ...(choice.keep ? { keep: choice.keep } : {})
    })
    if (typeof shaped === "string") return Effect.fail(new BadRequest({ reason: shaped }))
    return Effect.succeed({ ...shaped, description, classification, ...(amountParam ? { amountParam } : {}) })
  })
  const subscription = q.subscription && {
    header: q.subscription.header,
    ...(q.subscription.scheme ? { scheme: q.subscription.scheme } : {})
  }
  const definition = yield* invalid(decodeIntegration({
    id: q.id,
    baseUrl,
    ...(subscription ? { subscription } : {}),
    tools
  }))
  return {
    id: definition.id,
    title: api.title.slice(0, 100),
    baseUrl: definition.baseUrl,
    ...(q.subscription ? { subscription: q.subscription } : {}),
    tools: definition.tools,
    definition
  }
})
