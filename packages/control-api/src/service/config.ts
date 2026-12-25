import { JobIdSchema, TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Forbidden, NotFound } from "../domain/errors"
import { dbSlot, isDbSlot, levelsFor, resolve, SlotSchema } from "../domain/scopes"
import type { Binding, ConfigView, ScopeView, User } from "../domain/types"
import type { AuditStore, ConfigStore } from "../store/store"
import { allowed, parse, PluginsTag, require_, ScopesTag, store } from "./core"
import { reconcileSchedules, tenantJobs } from "./jobs"

type OwnScope = { level: Binding["level"]; scopeId: string; team?: string | undefined; jobId?: string | undefined }

/** The tenant, its teams and its jobs, as far as this customer's levels go. */
const ownScopes = (user: User) => Effect.gen(function*() {
  const scopes = yield* ScopesTag
  const teams = scopes.tenants[user.tenant]?.teams ?? []
  const jobs = yield* tenantJobs(user.tenant)
  const all: OwnScope[] = [
    { level: "tenant", scopeId: "" },
    ...teams.map((team): OwnScope => ({ level: "team", scopeId: team, team })),
    ...jobs.map((j): OwnScope => ({ level: "job", scopeId: j.id, team: j.team, jobId: j.id }))
  ]
  return all.filter((s) => scopes.levels.includes(s.level))
})

const scopeRef = (user: User, s: OwnScope, overrideAllowed: boolean): ResourceRef => ({
  type: "ConfigScope",
  id: `${user.tenant}/${s.level}/${s.scopeId}`,
  tenant: user.tenant,
  scope: { level: s.level, overrideAllowed }
})

/** Writing needs config/write, and also config/override when a wider level already set this slot (or closed it). */
const mayBind = (user: User, s: OwnScope, slot: string) => Effect.gen(function*() {
  const scopes = yield* ScopesTag
  const bindings = yield* store((x) => x.listBindings(user.tenant))
  if (!levelsFor(scopes, slot).includes(s.level)) return false
  const above = resolve(scopes, bindings, { tenant: user.tenant, team: s.team, jobId: s.jobId }, slot, s.level)
  const ref = scopeRef(user, s, above.open)
  if (!(yield* allowed(user, "config/write", ref))) return false
  return above.open && !above.effective ? true : yield* allowed(user, "config/override", ref)
})

/** The tenant's keys as a whole: which slots there are, and what is bound to each. */
const keysRef = (user: User) => scopeRef(user, { level: "tenant", scopeId: "" }, true)
export const mayReadKeys = (user: User) => allowed(user, "config/read", keysRef(user))

export const getConfig = Effect.fn("api.getConfig")(function*(user: User) {
  yield* require_(user, "config/read", keysRef(user))
  const scopes = yield* ScopesTag
  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const serverSlots = (yield* PluginsTag).list().flatMap((p) => p.secrets.map((x) => x.slot))
  const slots = [
    ...new Set([
      "llm.anthropic.apiKey",
      "llm.openai.apiKey",
      ...Object.keys(scopes.organization),
      ...serverSlots,
      ...(scopes.tenants[user.tenant]?.databases ?? []).map(dbSlot),
      ...bindings.map((x) => x.slot)
    ])
  ].sort()
  const views: ScopeView[] = []
  for (const s of yield* ownScopes(user)) {
    const target = { tenant: user.tenant, team: s.team, jobId: s.jobId }
    const own = slots.filter((slot) => levelsFor(scopes, slot).includes(s.level))
    views.push({
      level: s.level,
      scopeId: s.scopeId,
      slots: yield* Effect.forEach(own, (slot) => Effect.gen(function*() {
        const mine = bindings.find((b) => b.level === s.level && b.scopeId === s.scopeId && b.slot === slot)
        const narrower = s.level === "tenant" ? "team" : s.level === "team" ? "job" : undefined
        const e = resolve(scopes, bindings, target, slot, narrower).effective
        return {
          slot,
          ...(e ? { effective: { level: e.level, secret: e.secret } } : {}),
          ...(mine
            ? { own: { secret: mine.secret, allowOverride: mine.allowOverride, setBy: mine.setBy, setAt: mine.setAt } }
            : {}),
          canSet: yield* mayBind(user, s, slot)
        }
      }))
    })
  }
  return {
    levels: [...scopes.levels],
    secrets: [...(scopes.tenants[user.tenant]?.secrets ?? [])],
    scopes: views
  } satisfies ConfigView
})

const BindingKey = Schema.Struct({
  level: Schema.Literals(["tenant", "team", "job"]),
  scopeId: Schema.String,
  slot: SlotSchema
})
const BindingBody = Schema.Struct({ ...BindingKey.fields, secret: Schema.String, allowOverride: Schema.Boolean })

const findScope = (user: User, level: string, id: string) => Effect.gen(function*() {
  const found = (yield* ownScopes(user)).find((s) => s.level === level && s.scopeId === id)
  return found ?? (yield* Effect.fail(new NotFound()))
})

const auditBinding = (user: User, b: { level: string; scopeId: string; slot: string }, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, {
      ts,
      step: "config.binding",
      outcome: `${user.tenant} ${b.level}${b.scopeId ? ` ${b.scopeId}` : ""} ${b.slot} ${what} by ${user.id}`
    })
  )

export const putBinding = Effect.fn("api.putBinding")(function*(user: User, body: unknown) {
  const b = yield* parse(BindingBody, body)
  const scope = yield* findScope(user, b.level, b.scopeId)
  if (!(yield* mayBind(user, scope, b.slot))) return yield* Effect.fail(new Forbidden())
  const scopes = yield* ScopesTag
  if (isDbSlot(b.slot) && !scopes.tenants[user.tenant]?.databases?.map(dbSlot).includes(b.slot)) {
    return yield* Effect.fail(new BadRequest({ reason: "this tenant has no such data source" }))
  }
  if (!scopes.tenants[user.tenant]?.secrets.includes(b.secret)) {
    return yield* Effect.fail(new BadRequest({ reason: "not a secret name this tenant may use" }))
  }
  const setAt = yield* nowIso
  yield* store((s: ConfigStore) => s.putBinding({ ...b, tenant: user.tenant, setBy: user.id, setAt }))
  yield* auditBinding(user, b, `set to ${b.secret}${b.allowOverride ? "" : " (no override below)"}`, setAt)
  yield* reconcileSchedules(user.tenant) // a job whose key changed is out of the catalog until admitted again
  return { ok: true }
})

export const deleteBinding = Effect.fn("api.deleteBinding")(function*(user: User, body: unknown) {
  const b = yield* parse(BindingKey, body)
  const scope = yield* findScope(user, b.level, b.scopeId)
  yield* require_(user, "config/write", scopeRef(user, scope, true))
  yield* store((s: ConfigStore) => s.deleteBinding({ ...b, tenant: user.tenant }))
  yield* auditBinding(user, b, "removed", yield* nowIso)
  yield* reconcileSchedules(user.tenant)
  return { ok: true }
})

const ResolveBody = Schema.Struct({
  tenant: TenantIdSchema,
  jobId: Schema.optional(JobIdSchema),
  slot: SlotSchema
})

/** For the platform's own services: which secret NAME applies. No binding is an answer, not an error. */
export const resolveBinding = Effect.fn("api.resolveBinding")(function*(body: unknown) {
  const q = yield* parse(ResolveBody, body)
  const scopes = yield* ScopesTag
  const job = (yield* tenantJobs(q.tenant)).find((j) => j.id === q.jobId)
  const bindings = yield* store((s: ConfigStore) => s.listBindings(q.tenant))
  // A job this API does not know gets no database: it must not inherit the tenant's login.
  if (isDbSlot(q.slot) && q.jobId && !job) return {}
  const e = resolve(scopes, bindings, { tenant: q.tenant, team: job?.team, jobId: job?.id }, q.slot).effective
  // Nor does a job that needs its own login, when only a shared one is bound.
  if (isDbSlot(q.slot) && job?.ownDatabaseLogin && e?.level !== "job") return {}
  return e ? { secret: e.secret, level: e.level } : {}
})
