import { Effect, Option, Schema } from "effect"
import { Command, Component } from "effect/ui"
import { NavGroup } from "./nav"

// How the page is laid out, as the person likes it. The menu is the same on every page. On a chat's page the menu, the
// chat and its run stand side by side: each can be hidden, and the chat and the run each have more or less of the width,
// or the whole page. The choice is kept in this browser.

export const Panel = Schema.Literals(["menu", "chat", "run"])
export type Panel = typeof Panel.Type

export const ChatLayout = Schema.Struct({
  menu: Schema.Boolean,
  chat: Schema.Boolean,
  run: Schema.Boolean,
  /** One of them has the page to itself, whatever the three say: they are what it goes back to. */
  alone: Schema.NullOr(Schema.Literals(["chat", "run"])),
  /** How much of the width the chat has beside its run, in percent. */
  share: Schema.Number
})
export type ChatLayout = typeof ChatLayout.Type

export const DEFAULT_LAYOUT: ChatLayout = { menu: true, chat: true, run: true, alone: null, share: 40 }

/** Either side keeps enough to be read. */
export const SHARE = { min: 20, max: 80 } as const

const within = ({ max, min }: { readonly min: number; readonly max: number }, n: number) =>
  Math.min(max, Math.max(min, Math.round(n * 10) / 10))

export const withShare = (l: ChatLayout, share: number): ChatLayout => ({ ...l, share: within(SHARE, share) })

/** What is on the page. */
export const shownIn = ({ alone, chat, menu, run }: ChatLayout): Readonly<Record<Panel, boolean>> =>
  alone === null ? { menu, chat, run } : { menu: false, chat: alone === "chat", run: alone === "run" }

/** Gives one of them the page; again, and what was there before is back. */
export const maximised = (l: ChatLayout, panel: "chat" | "run"): ChatLayout => ({
  ...l,
  alone: l.alone === panel ? null : panel
})

/** Shows or hides one of them, from what is on the page now. The chat and its run are never both hidden. */
export const toggled = (l: ChatLayout, panel: Panel): ChatLayout => {
  const shown = shownIn(l)
  const next = { ...shown, [panel]: !shown[panel] }
  return {
    ...l,
    alone: null,
    menu: next.menu,
    chat: next.chat || !next.run && panel === "run",
    run: next.run || !next.chat && panel === "chat"
  }
}

export const isDefault = (l: ChatLayout) =>
  Object.entries(DEFAULT_LAYOUT).every(([k, v]) => l[k as keyof ChatLayout] === v)

/** What was kept, if it is still a layout that can be shown. */
export const layoutOf = (kept: unknown): ChatLayout => {
  const l = Option.getOrElse(Schema.decodeUnknownOption(ChatLayout)(kept), () => DEFAULT_LAYOUT)
  return Number.isFinite(l.share) && (l.chat || l.run) ? withShare(l, l.share) : DEFAULT_LAYOUT
}

/** The menu's width in pixels. The first is that of the style sheet (15rem). */
export const MENU = { min: 160, max: 480, first: 240 } as const
/** The height of the account below its pages. At first it is as high as what is in it, which is about this. */
export const ACCOUNT = { min: 48, max: 480, first: 120 } as const

/** What of the menu folds: its sections, and below them who is signed in, with the theme and the way out. */
export const Section = Schema.Literals([...NavGroup.literals, "account"])
export type Section = typeof Section.Type

export const MenuLayout = Schema.Struct({
  /** None: as wide as it first was. */
  width: Schema.NullOr(Schema.Number),
  /** How high the account is. None: as high as what is in it. */
  account: Schema.NullOr(Schema.Number),
  /** The sections of which only the title shows, and the page one is on. */
  folded: Schema.Array(Section)
})
export type MenuLayout = typeof MenuLayout.Type

export const DEFAULT_MENU: MenuLayout = { width: null, account: null, folded: [] }

export const isDefaultMenu = (m: MenuLayout) => m.width === null && m.account === null && m.folded.length === 0

const sized = (sizes: typeof MENU | typeof ACCOUNT, size: number | null) =>
  size === null ? null : Math.round(within(sizes, size))

export const withWidth = (m: MenuLayout, width: number | null): MenuLayout => ({ ...m, width: sized(MENU, width) })
export const withAccount = (m: MenuLayout, height: number | null): MenuLayout => ({
  ...m,
  account: sized(ACCOUNT, height)
})

/** Folds a section, or opens it again. */
export const foldedOrNot = (m: MenuLayout, section: Section): MenuLayout => ({
  ...m,
  folded: m.folded.includes(section) ? m.folded.filter((s) => s !== section) : [...m.folded, section]
})

export const menuOf = (kept: unknown): MenuLayout => {
  const m = Option.getOrElse(Schema.decodeUnknownOption(MenuLayout)(kept), () => DEFAULT_MENU)
  return [m.width, m.account].every((n) => n === null || Number.isFinite(n))
    ? withAccount(withWidth(m, m.width), m.account)
    : DEFAULT_MENU
}

const KEY = "chat-layout"
const MENU_KEY = "menu-layout"

/** What was chosen here; a browser that keeps nothing starts as a new one does. */
const kept = <A>(key: string, read: (value: unknown) => A): A => {
  try {
    return read(JSON.parse(localStorage.getItem(key) ?? "null"))
  } catch {
    return read(null)
  }
}
export const keptLayout = () => kept(KEY, layoutOf)
export const keptMenu = () => kept(MENU_KEY, menuOf)

const keep = (key: string, value: unknown) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {
      // It still applies to this visit.
    }
  }).pipe(Effect.as(Component.noop))

export const KeepLayout = Command.make(
  "console/KeepLayout",
  { args: { layout: ChatLayout } },
  ({ layout }) => keep(KEY, layout)
)
export const KeepMenu = Command.make(
  "console/KeepMenu",
  { args: { layout: MenuLayout } },
  ({ layout }) => keep(MENU_KEY, layout)
)
