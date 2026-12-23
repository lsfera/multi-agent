import type { PackSettingView } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { chosen, said, typedFrom } from "./packSettings"

const settings: ReadonlyArray<PackSettingView> = [
  { id: "address", label: "Address", kind: "address", of: "parcels", required: true },
  { id: "key", label: "Key", kind: "key", of: "parcels", required: false, default: "api-parcels" },
  { id: "model", label: "Model", kind: "model", required: false, default: { provider: "ollama", id: "small" } },
  {
    id: "when",
    label: "When",
    kind: "schedule",
    of: "late",
    required: false,
    default: { cron: "0 7 * * 1", timezone: "Europe/Rome", overlap: "skip" }
  },
  { id: "days", label: "Days", kind: "input", of: "late", field: "days", type: "number", required: false, default: 5 },
  {
    id: "loud",
    label: "Loud",
    kind: "input",
    of: "late",
    field: "loud",
    type: "boolean",
    required: false,
    default: true
  },
  { id: "note", label: "Note", kind: "input", of: "late", field: "note", type: "string", required: true }
]
const start = typedFrom(settings)

describe("a pack's settings as typed", () => {
  it("starts from the pack's defaults and sends nothing that was left alone", () => {
    expect(start).toMatchObject({ address: "", key: "api-parcels", "model/id": "small", days: "5", loud: "true" })
    expect(chosen(settings, start)).toEqual({})
    // Changed and changed back.
    expect(chosen(settings, { ...start, key: "api-parcels" })).toEqual({})
  })

  it("sends each changed setting as the value the API takes", () => {
    expect(chosen(settings, {
      ...start,
      address: " https://api.parcels.example ",
      "model/id": "large",
      "when/timezone": "Europe/Paris",
      days: "7",
      loud: "false",
      note: " as typed "
    })).toEqual({
      address: "https://api.parcels.example",
      model: { provider: "ollama", id: "large" },
      when: { cron: "0 7 * * 1", timezone: "Europe/Paris", overlap: "skip" },
      days: 7,
      loud: false,
      note: " as typed "
    })
  })

  it("sends an interval without the cron line it takes the place of", () => {
    expect(chosen(settings, { ...start, "when/repeat": "every", "when/every": "1d" }))
      .toEqual({ when: { every: "1d", overlap: "skip" } })
    const every: PackSettingView = { ...settings[3]!, default: { every: "1h", overlap: "allow_all" } }
    expect(typedFrom([every])).toMatchObject({
      "when/repeat": "every",
      "when/every": "1h",
      "when/overlap": "allow_all"
    })
  })

  it("starts from what a tenant chose before, and sends it again with what is changed now", () => {
    const has = { address: "https://api.parcels.example", days: 9, when: { every: "1d", overlap: "skip" }, gone: "x" }
    const typed = typedFrom(settings, has)
    expect(typed).toMatchObject({
      days: "9",
      "when/repeat": "every",
      "when/every": "1d",
      "when/cron": "",
      loud: "true"
    })
    const { gone: _, ...still } = has // a setting the pack no longer has is not sent
    expect(chosen(settings, typed)).toEqual(still)
    // Put back to what the pack says: it follows the pack again.
    expect(chosen(settings, { ...typed, days: "5" })).toEqual({ address: has.address, when: has.when })
  })

  it("keeps a schedule that starts paused, though it has no box for it", () => {
    const when = { every: "1d", overlap: "skip", startPaused: true }
    const typed = typedFrom(settings, { when })
    expect(chosen(settings, typed)).toEqual({ when })
    expect(chosen(settings, { ...typed, "when/every": "2d" })).toEqual({ when: { ...when, every: "2d" } })
    const paused: PackSettingView = {
      ...settings[3]!,
      default: { cron: "0 7 * * 1", timezone: "UTC", ...when, every: undefined }
    }
    expect(chosen([paused], typedFrom([paused]))).toEqual({})
    // Chosen to start at once, where the pack's own is paused.
    const atOnce = { when: { every: "1d", overlap: "skip", startPaused: false } }
    expect(chosen([paused], typedFrom([paused], atOnce))).toEqual(atOnce)
  })

  it("sends what is not a number as it was typed, never as another number", () => {
    for (const days of ["", "five", "1e999", "NaN"]) expect(chosen(settings, { ...start, days })).toEqual({ days })
  })

  it("says a chosen value in words", () => {
    expect([
      said("https://x.example"),
      said(7),
      said({ provider: "openai", id: "m" }),
      said({ every: "1d", overlap: "skip" }),
      said({ every: "1d", overlap: "skip", startPaused: true }),
      said({ cron: "0 7 * * 1", timezone: "Europe/Rome", overlap: "skip" })
    ]).toEqual([
      "https://x.example",
      "7",
      "openai m",
      "every 1d",
      "every 1d, paused at first",
      "cron 0 7 * * 1 (Europe/Rome)"
    ])
  })
})
