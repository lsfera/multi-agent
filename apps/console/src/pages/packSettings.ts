import type { PackSettingView } from "@agent-platform/contracts"

// A pack's settings as a form: every value is typed as text, and only what differs from the pack's own default is sent,
// so that what a tenant left alone follows the pack. The control API checks every value; what cannot be read here is
// sent as it was typed, for the preview to say what is wrong with it.

/** What was typed, by field: the setting's id, or for one of several values `<id>/<part>`. */
export type Typed = Readonly<Record<string, string>>

/** The fields a setting is typed in. A pack's ids have no slash, so no two settings share one. */
export const fieldsOf = (s: PackSettingView): ReadonlyArray<string> =>
  s.kind === "model"
    ? ["provider", "id"].map((x) => `${s.id}/${x}`)
    : s.kind === "schedule"
    // `paused` has no box of its own: it is kept as it was chosen, through the API, or by the pack.
    ? ["repeat", "every", "cron", "timezone", "overlap", "paused"].map((x) => `${s.id}/${x}`)
    : [s.id]

const text = (v: unknown) => v === undefined ? "" : String(v)

/**
 * What the form starts from: the pack's defaults, and over them what the tenant chose before (`has`). A required setting
 * that was never given starts empty, as each tenant gives its own.
 */
export const typedFrom = (
  settings: ReadonlyArray<PackSettingView>,
  has: Readonly<Record<string, unknown>> = {}
): Typed =>
  Object.fromEntries(settings.flatMap((s): ReadonlyArray<readonly [string, string]> => {
    const d: unknown = Object.hasOwn(has, s.id) ? has[s.id] : s.default
    const value: Readonly<Record<string, unknown>> = typeof d === "object" ? { ...d } : {}
    if (s.kind === "schedule") {
      return [
        [`${s.id}/repeat`, value.cron === undefined && value.every !== undefined ? "every" : "cron"],
        [`${s.id}/every`, text(value.every)],
        [`${s.id}/cron`, text(value.cron)],
        [`${s.id}/timezone`, text(value.timezone)],
        [`${s.id}/overlap`, text(value.overlap ?? "skip")],
        [`${s.id}/paused`, text(value.startPaused)]
      ]
    }
    return s.kind === "model"
      ? fieldsOf(s).map((f) => [f, text(value[f.slice(s.id.length + 1)])] as const)
      : [[s.id, typeof d === "object" ? "" : text(d)]]
  }))

const valueOf = (s: PackSettingView, typed: Typed): unknown => {
  const at = (field: string) => (typed[field] ?? "").trim()
  switch (s.kind) {
    case "model":
      return { provider: at(`${s.id}/provider`), id: at(`${s.id}/id`) }
    case "schedule": {
      const paused = at(`${s.id}/paused`)
      const rest = { overlap: at(`${s.id}/overlap`), ...(paused === "" ? {} : { startPaused: paused === "true" }) }
      return at(`${s.id}/repeat`) === "every"
        ? { every: at(`${s.id}/every`), ...rest }
        : { cron: at(`${s.id}/cron`), timezone: at(`${s.id}/timezone`), ...rest }
    }
    case "input": {
      const said = at(s.id)
      if (s.type === "number") return said !== "" && Number.isFinite(Number(said)) ? Number(said) : said
      return s.type === "boolean" ? (said === "true" ? true : said === "false" ? false : said) : typed[s.id] ?? ""
    }
    default:
      return at(s.id)
  }
}

/** What is sent: the settings that differ from the pack's own. One left empty that has no default is missing, and the preview says so. */
export const chosen = (settings: ReadonlyArray<PackSettingView>, typed: Typed): Readonly<Record<string, unknown>> => {
  const before = typedFrom(settings)
  return Object.fromEntries(
    settings
      .filter((s) => fieldsOf(s).some((f) => (typed[f] ?? "") !== before[f]))
      .map((s) => [s.id, valueOf(s, typed)])
  )
}

/** A setting's value in words, for a pack that is installed. */
export const said = (value: unknown): string => {
  if (value === null || typeof value !== "object") return String(value)
  const v = value as Readonly<Record<string, unknown>>
  const paused = v.startPaused === true ? ", paused at first" : ""
  if (typeof v.cron === "string") return `cron ${v.cron} (${text(v.timezone)})${paused}`
  if (typeof v.every === "string") return `every ${v.every}${paused}`
  return typeof v.id === "string" ? [v.provider, v.id].filter(Boolean).join(" ") : JSON.stringify(value)
}
