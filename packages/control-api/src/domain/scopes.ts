import { type ConfigSource, isPlatformSecret, SecretName } from "@agent-platform/arc-config"
import { Effect, Option, Schema } from "effect"
import { Unavailable } from "./errors"
import { ConcurrentRunsSchema } from "./turns"
import type { Binding, ScopeLevel } from "./types"

// Where a setting (an API key, a server password) comes from. A slot is bound to a secret NAME at a level; values stay in
// the secret store. The organization's levels, teams and permitted names live in git; narrower bindings are made in the
// console. The most specific binding wins, unless a wider one does not allow override.

/** A secret a tenant may use. The platform's own are never one: bound to a slot, one would be sent to that slot's server. */
const TenantSecret = SecretName.check(
  Schema.makeFilter((name) => isPlatformSecret(name) ? `${name} is the platform's own secret` : undefined)
)
const isTenantSecret = Schema.is(TenantSecret)

const ORDER = ["organization", "tenant", "team", "job"] as const
export const SlotSchema = Schema.String.check(
  Schema.isPattern(/^(llm\.[a-z0-9-]+\.apiKey|mcp\.[a-z0-9-]+\.[a-z0-9_-]+|db\.[a-z0-9-]+\.url)$/)
)
/** The connection string of one data source (db-catalog/<id>). */
export const dbSlot = (source: string) => `db.${source}.url`
export const isDbSlot = (slot: string) => slot.startsWith("db.")
const PoolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))
export const ScopesSchema = Schema.Struct({
  /** Which levels this customer uses, widest first. `organization` is always one. */
  levels: Schema.Array(Schema.Literals(ORDER)).check(
    Schema.makeFilter((levels) =>
      levels[0] === "organization" &&
        levels.every((l, i) => {
          const wider = levels[i - 1] // none for the first level
          return wider === undefined || ORDER.indexOf(l) > ORDER.indexOf(wider)
        })
        ? undefined
        : "levels must start with organization and go from wider to narrower"
    )
  ),
  organization: Schema.Record(SlotSchema, Schema.Struct({ secret: TenantSecret, allowOverride: Schema.Boolean })).check(
    // Tenants must not end up sharing a database login by default.
    Schema.makeFilter((o) => Object.keys(o).some(isDbSlot) ? "database slots start at tenant level" : undefined)
  ),
  /** Per tenant: its teams, and the only secret names it may bind (so one tenant cannot borrow another's key). */
  tenants: Schema.Record(
    Schema.String,
    Schema.Struct({
      teams: Schema.Array(Schema.NonEmptyString),
      secrets: Schema.Array(TenantSecret),
      /** Runs of this tenant that may be at work at once, however they start; the others wait. Absent: no limit. */
      concurrentRuns: Schema.optional(ConcurrentRunsSchema),
      /**
       * The worker machines this tenant's runs are done on, by the name that these say as theirs (POOL, docs/hosts.md).
       * Absent: those of every tenant that names none.
       */
      pool: Schema.optional(PoolName),
      /** Data sources (db-catalog ids) this tenant has: each gets a `db.<id>.url` slot. */
      databases: Schema.optional(Schema.Array(Schema.NonEmptyString)),
      /**
       * Peers (peer-catalog ids) its agents may ask. The token of each must also be in `apiKeys` with the host of its
       * card, so it is sent nowhere else.
       */
      peers: Schema.optional(Schema.Array(Schema.NonEmptyString)),
      /** Skills (skills/ ids) its agents may be given. */
      skills: Schema.optional(Schema.Array(Schema.NonEmptyString)),
      /**
       * Secrets that may be used as the key of an API integration, each with the only hosts it may be sent to. An
       * administrator sets an integration's address in the console, so without this any secret could be sent anywhere.
       */
      apiKeys: Schema.optional(
        // The names are checked here: a record leaves out a key that its own schema does not take, without a word.
        Schema.Record(Schema.String, Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1))).check(
          Schema.makeFilter((keys) => {
            const wrong = Object.keys(keys).find((name) => !isTenantSecret(name))
            return wrong === undefined ? undefined : `${wrong} is not the name of a secret a tenant may use`
          })
        )
      ),
      /**
       * Secrets a webhook of a job made in the console may be checked with. A tenant admin picks one when making the
       * job, so without this list any secret could become a hook's: jobs in git name theirs in the file.
       */
      hookSecrets: Schema.optional(Schema.Array(TenantSecret)),
      /**
       * Who may call this tenant's jobs over A2A: client id to the secret that holds its bearer token. Which jobs each
       * may call is the job's `a2a.clients`.
       */
      a2aClients: Schema.optional(Schema.Record(Schema.NonEmptyString, TenantSecret)),
      /**
       * The chat channel that is told when an approval waits: the secret that is its address, as whoever has that can
       * write there. Absent: nobody is told, and approvers look at the console.
       */
      approvalsChannel: Schema.optional(TenantSecret)
    })
  )
})
export type Scopes = typeof ScopesSchema.Type

/** The pool of a tenant that names none. The operator's program says the same (apps/operator, `prepare.ts`). */
export const COMMON_POOL = "shared"
/** The pools of worker machines, each with its tenants. */
export const poolsOf = (scopes: Scopes): ReadonlyMap<string, readonly string[]> => {
  const pools = new Map<string, string[]>()
  for (const [tenant, { pool = COMMON_POOL }] of Object.entries(scopes.tenants)) {
    pools.set(pool, [...pools.get(pool) ?? [], tenant])
  }
  return pools
}

export const noScopes: Scopes = { levels: ["organization", "tenant"], organization: {}, tenants: {} }

export const loadScopes = (source: ConfigSource) =>
  source.read("scopes.json").pipe(
    Effect.mapError((cause) => new Unavailable({ cause })),
    // No scopes document is a fault: without it nothing says which secret names a tenant may use.
    Effect.flatMap(Option.match({
      onNone: () => Effect.fail(new Unavailable({ cause: "no scopes.json" })),
      onSome: (text) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(ScopesSchema))(text).pipe(
          Effect.mapError((cause) => new Unavailable({ cause }))
        )
    }))
  )

export const isLlmSlot = (slot: string) => slot.startsWith("llm.")

/**
 * A running server cannot change its password per call, so server slots stop at tenant level. Database connections are
 * opened per call, so they reach down to a job, but never come from the organization.
 */
export const levelsFor = (scopes: Scopes, slot: string): readonly ScopeLevel[] => {
  if (isLlmSlot(slot)) return scopes.levels
  if (isDbSlot(slot)) return scopes.levels.filter((l) => l !== "organization")
  return scopes.levels.filter((l) => l === "organization" || l === "tenant")
}

export interface Target {
  tenant: string
  team?: string | undefined
  jobId?: string | undefined
}

export interface Resolution {
  /** The binding in force, if any. */
  effective?: { level: ScopeLevel; scopeId: string; secret: string } | undefined
  /** May a level narrower than the ones looked at set its own? */
  open: boolean
}

/** The scope id a target has at a level; undefined when the target has nothing at that level. */
const scopeId = (target: Target, level: ScopeLevel): string | undefined =>
  level === "organization" || level === "tenant" ? "" : level === "team" ? target.team : target.jobId

export function resolve(
  scopes: Scopes,
  bindings: readonly Binding[],
  target: Target,
  slot: string,
  /** Stop before this level: what a binding made at it would inherit. */
  before?: ScopeLevel
): Resolution {
  let out: Resolution = { open: true }
  const allowed = new Set(scopes.tenants[target.tenant]?.secrets ?? [])
  for (const level of levelsFor(scopes, slot)) {
    if (level === before) break
    const id = scopeId(target, level)
    if (id === undefined || !out.open) continue
    if (level === "organization") {
      const b = scopes.organization[slot]
      if (b) out = { effective: { level, scopeId: id, secret: b.secret }, open: b.allowOverride }
      continue
    }
    const b = bindings.find((x) =>
      x.tenant === target.tenant && x.level === level && x.scopeId === id && x.slot === slot
    )
    if (!b) continue
    // A name that is no longer permitted stops the search: fail closed rather than fall back to a wider key.
    out = allowed.has(b.secret)
      ? { effective: { level, scopeId: id, secret: b.secret }, open: b.allowOverride }
      : { open: false }
  }
  return out
}
