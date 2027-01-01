import { SkillSchema } from "@agent-platform/arc-llm"
import { Effect, Schema } from "effect"
import { ask, type ControlApi, ofTenant } from "./ask"

/** One list the control API has for a tenant, and how a worker reads it. */
const listOf =
  <S extends Schema.ConstraintDecoder<unknown>>(path: string, answer: S) =>
  (apiUrl: string, ingestToken: string, tenant: string, fetchImpl?: typeof fetch) =>
    ask({ apiUrl, ingestToken, fetchImpl }, ofTenant(path, tenant), answer)

const Grants = Schema.Array(Schema.Struct({
  serverId: Schema.String,
  entryHash: Schema.String,
  tools: Schema.Array(Schema.String),
  url: Schema.String,
  /** Of an installed server, for one that says which machine it is on: whether it is up there, and on another. */
  here: Schema.optional(Schema.Boolean),
  elsewhere: Schema.optional(Schema.Boolean)
}))
/** The catalog servers a worker may connect to for its tenant. */
export const fetchGrants = listOf("/plugins/grants", Grants)
/** The same, as they are seen from one of the tenant's worker machines. */
export const fetchGrantsAt = (api: ControlApi, tenant: string, host: string) =>
  ask(api, `${ofTenant("/plugins/grants", tenant)}&host=${encodeURIComponent(host)}`, Grants)

/** The agents made in the console for a worker's tenant: undecoded specs, for the worker to decode strictly. */
export const fetchAgentDefinitions = listOf("/definitions/agents", Schema.Array(Schema.Unknown))

/** The API integrations saved for a worker's tenant. */
export const fetchIntegrations = listOf(
  "/integrations",
  Schema.Array(Schema.Struct({
    id: Schema.String,
    baseUrl: Schema.String,
    subscription: Schema.optional(Schema.Struct({
      header: Schema.String,
      secret: Schema.String,
      // Without it, a bearer key would be sent bare.
      scheme: Schema.optional(Schema.Literals(["bearer", "basic"]))
    })),
    /** Checked again by the worker's side on every call that would send the key. */
    keyPermitted: Schema.Boolean,
    /** Hash of the definition. A run is held to it and records it. */
    version: Schema.NonEmptyString,
    /** Decoded strictly by whoever serves them. */
    tools: Schema.Array(Schema.Unknown)
  }))
)

/** The peers the tenant may ask, and the version of each: the worker compares with its own copy of peer-catalog/. */
export const fetchPeers = listOf(
  "/peers",
  Schema.Array(Schema.Struct({
    id: Schema.String,
    version: Schema.String,
    /** The content of one added in the console, which no worker has a copy of. Decoded by whoever calls it. */
    peer: Schema.optional(Schema.Unknown)
  }))
)

/** The skills a worker's tenant may use, with the version of each as the control API has it. */
export const fetchSkills = listOf(
  "/skills",
  Schema.Array(Schema.Struct({
    id: Schema.String,
    version: Schema.NonEmptyString,
    /** The content of one written in the console, which no worker has a copy of. */
    skill: Schema.optional(SkillSchema)
  }))
)

/** The data sources a worker's tenant has, with the version of each as the control API read it from git. */
export const fetchDatabases = listOf(
  "/databases",
  Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.NonEmptyString }))
)

const Binding = Schema.Struct({ secret: Schema.optional(Schema.String), level: Schema.optional(Schema.String) })

/** Asks the control API which secret name applies to a tenant (and job) for a slot. */
export const fetchBinding = (
  apiUrl: string,
  ingestToken: string,
  query: { tenant: string; jobId?: string | undefined; slot: string },
  fetchImpl?: typeof fetch
) => Effect.map(ask({ apiUrl, ingestToken, fetchImpl }, "/bindings/resolve", Binding, query), (a) => a.secret)
