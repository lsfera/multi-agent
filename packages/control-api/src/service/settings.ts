import { Effect, Schema } from "effect"
import { nowIso } from "../clock"
import type { TenantSettings, User } from "../types"
import { parse, require_, settingsRef, store } from "./core"

const SettingsBody = Schema.Struct({ separationOfDuties: Schema.Boolean })

export const me = Effect.fn("api.me")((user: User) =>
  Effect.map(store((s) => s.getSettings(user.tenant)), (settings) => ({ user, settings }))
)

export const getSettings = Effect.fn("api.getSettings")(function*(user: User) {
  yield* require_(user, "settings/read", settingsRef(user))
  return yield* store((s) => s.getSettings(user.tenant))
})

export const putSettings = Effect.fn("api.putSettings")(function*(user: User, body: unknown) {
  yield* require_(user, "settings/write", settingsRef(user))
  const { separationOfDuties } = yield* parse(SettingsBody, body)
  const next: TenantSettings = { tenant: user.tenant, separationOfDuties }
  yield* store((s) => s.putSettings(next))
  const ts = yield* nowIso
  yield* store((s) =>
    s.appendAudit({
      runId: "-",
      ts,
      step: "settings.updated",
      outcome: `separationOfDuties=${separationOfDuties} by ${user.id}`
    })
  )
  return next
})
