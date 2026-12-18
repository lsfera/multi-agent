import { SkillSchema } from "@agent-platform/arc-llm"
import { Effect, Schema } from "effect"
import { ControlApiUnavailable } from "./errors"

const GrantsAnswer = Schema.Array(Schema.Struct({
  serverId: Schema.String,
  entryHash: Schema.String,
  tools: Schema.Array(Schema.String),
  url: Schema.String
}))

/** The catalog servers a worker may connect to for its tenant. */
export const fetchGrants = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/plugins/grants?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(GrantsAnswer)(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )

const Answer = Schema.Struct({ secret: Schema.optional(Schema.String), level: Schema.optional(Schema.String) })

/** Asks the control API which secret name applies to a tenant (and job) for a slot. */
export const fetchBinding = (
  apiUrl: string,
  ingestToken: string,
  query: { tenant: string; jobId?: string | undefined; slot: string },
  fetchImpl: typeof fetch = fetch
): Effect.Effect<string | undefined, ControlApiUnavailable> =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/bindings/resolve`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "x-ingest-token": ingestToken },
        body: JSON.stringify(query)
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(Answer)(raw).pipe(Effect.mapError((cause) => new ControlApiUnavailable({ cause })))
    ),
    Effect.map((a) => a.secret)
  )

const IntegrationsAnswer = Schema.Array(Schema.Struct({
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

/** The agents made in the console for a worker's tenant: undecoded specs, for the worker to decode strictly. */
export const fetchAgentDefinitions = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/definitions/agents?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown))(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )

/** The API integrations saved for a worker's tenant. */
export const fetchIntegrations = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/integrations?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(IntegrationsAnswer)(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )

const DatabasesAnswer = Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.NonEmptyString }))
/** `skill`: the content of one written in the console, which no worker has a copy of. */
const SkillsAnswer = Schema.Array(
  Schema.Struct({ id: Schema.String, version: Schema.NonEmptyString, skill: Schema.optional(SkillSchema) })
)

/** The skills a worker's tenant may use, with the version of each as the control API has it. */
const PeersAnswer = Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.String }))

/** The peers the tenant may ask, and the version of each: the worker compares with its own copy of peer-catalog/. */
export const fetchPeers = (apiUrl: string, ingestToken: string, tenant: string, fetchImpl: typeof fetch = fetch) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/peers?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(PeersAnswer)(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )

export const fetchSkills = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/skills?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(SkillsAnswer)(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )

/** The data sources a worker's tenant has, with the version of each as the control API read it from git. */
export const fetchDatabases = (
  apiUrl: string,
  ingestToken: string,
  tenant: string,
  fetchImpl: typeof fetch = fetch
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(`${apiUrl}/internal/databases?tenant=${encodeURIComponent(tenant)}`, {
        signal,
        headers: { "x-ingest-token": ingestToken }
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (cause) => new ControlApiUnavailable({ cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(DatabasesAnswer)(raw).pipe(
        Effect.mapError((cause) => new ControlApiUnavailable({ cause }))
      )
    )
  )
