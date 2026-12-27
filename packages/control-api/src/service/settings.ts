import { AmountCapSchema, type TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { nowIso } from "../domain/clock"
import { BadRequest } from "../domain/errors"
import { LATE_MS } from "../domain/notices"
import type { Me, SettingsView, TenantSettings, User } from "../domain/types"
import type { ApprovalStore, AuditStore, ConfigStore, LockStore, MoveStore } from "../store/store"
import { parse, require_, ScopesTag, settingsRef, store, StoreTag } from "./core"

// A setting left out keeps its value; a body that changes nothing names nothing.
const SettingsBody = Schema.Struct({
  separationOfDuties: Schema.optional(Schema.Boolean),
  amountCapped: Schema.optional(Schema.Boolean),
  amountCap: Schema.optional(AmountCapSchema)
})

/** Who this is, and whether their tenant is being moved elsewhere, or was: then the console says so. */
export const me = Effect.fn("api.me")(function*(user: User) {
  const settings = yield* store((s: ConfigStore) => s.getSettings(user.tenant))
  const move = yield* store((s: MoveStore) => s.getMove(user.tenant))
  return {
    user,
    settings,
    ...(move === undefined || move.state === "opening"
      ? {}
      : { move: { state: move.state, since: move.since, ...(move.to ? { to: move.to } : {}) } })
  } satisfies Me
})

export const getSettings = Effect.fn("api.getSettings")(function*(user: User) {
  yield* require_(user, "settings/read", settingsRef(user))
  const settings = yield* store((s: ConfigStore) => s.getSettings(user.tenant))
  if ((yield* ScopesTag).tenants[user.tenant]?.approvalsChannel === undefined) return settings satisfies SettingsView
  const [late] = yield* store((s: ApprovalStore) => s.countUntoldApprovals([user.tenant], LATE_MS))
  return {
    ...settings,
    channel: late === undefined ? { untold: 0 } : { untold: late.untold, since: late.since }
  } satisfies SettingsView
})

/** What the policy layer reads at every check: the tenant's cap and whether it is on, for workers (ingest token). */
export const workerLimits = Effect.fn("api.workerLimits")(function*(tenant: TenantId) {
  const { amountCapped, amountCap } = yield* store((s: ConfigStore) => s.getSettings(tenant))
  return { amountCapped, amountCap }
})

/** A change is of what is there: two administrators' changes at once are both kept. */
const oneSettingsChange = <A, E, R>(change: Effect.Effect<A, E, R>, user: User) =>
  Effect.gen(function*() {
    const locks: LockStore = yield* StoreTag
    return yield* locks.withLock(`settings:${user.tenant}`, change)
  })

export const putSettings = Effect.fn("api.putSettings")(function*(user: User, body: unknown) {
  yield* require_(user, "settings/write", settingsRef(user))
  const said = yield* parse(SettingsBody, body)
  if (said.separationOfDuties === undefined && said.amountCapped === undefined && said.amountCap === undefined) {
    return yield* Effect.fail(new BadRequest({ reason: "no setting to change" }))
  }
  const was = yield* store((s: ConfigStore) => s.getSettings(user.tenant))
  const next: TenantSettings = {
    tenant: user.tenant,
    separationOfDuties: said.separationOfDuties ?? was.separationOfDuties,
    amountCapped: said.amountCapped ?? was.amountCapped,
    amountCap: said.amountCap ?? was.amountCap
  }
  yield* store((s: ConfigStore) => s.putSettings(next))
  const changed = [
    ...(next.separationOfDuties === was.separationOfDuties ? [] : [`separationOfDuties=${next.separationOfDuties}`]),
    ...(next.amountCapped === was.amountCapped ? [] : [`amountCapped=${next.amountCapped}`]),
    ...(next.amountCap === was.amountCap ? [] : [`amountCap ${was.amountCap} -> ${next.amountCap}`])
  ]
  if (changed.length > 0) {
    const ts = yield* nowIso
    yield* store((s: AuditStore) =>
      s.appendTenantAudit(user.tenant, { ts, step: "settings.updated", outcome: `${changed.join(", ")} by ${user.id}` })
    )
  }
  return next
}, oneSettingsChange)
