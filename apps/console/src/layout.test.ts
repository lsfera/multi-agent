import { describe, expect, it } from "vitest"
import {
  type ChatLayout,
  DEFAULT_LAYOUT,
  DEFAULT_MENU,
  foldedOrNot,
  isDefault,
  isDefaultMenu,
  layoutOf,
  maximised,
  menuOf,
  shownIn,
  toggled,
  withAccount,
  withShare,
  withWidth
} from "./layout"

const shown = (l: ChatLayout) => Object.entries(shownIn(l)).filter(([, on]) => on).map(([p]) => p)

describe("the layout of a chat's page", () => {
  it("hides and shows each panel", () => {
    expect(shown(DEFAULT_LAYOUT)).toEqual(["menu", "chat", "run"])
    expect(shown(toggled(DEFAULT_LAYOUT, "menu"))).toEqual(["chat", "run"])
    expect(shown(toggled(DEFAULT_LAYOUT, "run"))).toEqual(["menu", "chat"])
    expect(toggled(toggled(DEFAULT_LAYOUT, "chat"), "chat")).toEqual(DEFAULT_LAYOUT)
  })

  it("never hides both the chat and its run: hiding the last shows the other", () => {
    const chatOnly = toggled(DEFAULT_LAYOUT, "run")
    expect(shown(toggled(chatOnly, "chat"))).toEqual(["menu", "run"])
    const runOnly = toggled(DEFAULT_LAYOUT, "chat")
    expect(shown(toggled(runOnly, "run"))).toEqual(["menu", "chat"])
  })

  it("gives the chat or the run the page, and goes back to what was there before", () => {
    const before = withShare(toggled(DEFAULT_LAYOUT, "menu"), 55)
    const alone = maximised(before, "chat")
    expect(shown(alone)).toEqual(["chat"])
    expect(shown(maximised(alone, "run"))).toEqual(["run"])
    expect(maximised(alone, "chat")).toEqual(before)
    expect(maximised(maximised(alone, "run"), "run")).toEqual(before)
  })

  it("toggles from what is on the page when one has it alone", () => {
    const alone = maximised(withShare(DEFAULT_LAYOUT, 55), "chat")
    expect(shown(toggled(alone, "menu"))).toEqual(["menu", "chat"])
    expect(shown(toggled(alone, "run"))).toEqual(["chat", "run"])
    expect(shown(toggled(alone, "chat"))).toEqual(["run"])
    expect(toggled(alone, "run").share).toBe(55)
    expect(shown(toggled(maximised(alone, "run"), "run"))).toEqual(["chat"])
  })

  it("keeps enough of both sides to be read", () => {
    expect(withShare(DEFAULT_LAYOUT, 3).share).toBe(20)
    expect(withShare(DEFAULT_LAYOUT, 97).share).toBe(80)
    expect(withShare(DEFAULT_LAYOUT, 61.234).share).toBe(61.2)
  })

  it("starts as new from whatever is no layout", () => {
    const own = { menu: false, chat: true, run: false, alone: null, share: 40 }
    expect(layoutOf(own)).toEqual(own)
    expect(layoutOf({ ...own, share: 99 }).share).toBe(80)
    for (const bad of [
      null,
      "x",
      {},
      { ...own, share: "wide" },
      { ...own, share: NaN },
      { ...own, chat: false },
      { ...own, alone: "menu" }
    ]) {
      expect(layoutOf(bad)).toEqual(DEFAULT_LAYOUT)
    }
    expect([isDefault(DEFAULT_LAYOUT), isDefault(own)]).toEqual([true, false])
  })
})

describe("the menu", () => {
  it("stays wide enough to be read", () => {
    expect([300.4, 20, 9000, null].map((w) => withWidth(DEFAULT_MENU, w).width)).toEqual([300, 160, 480, null])
  })

  it("gives the account more or less height, always enough for the name", () => {
    expect([200.2, 5, 9000, null].map((n) => withAccount(DEFAULT_MENU, n).account)).toEqual([200, 48, 480, null])
    expect(isDefaultMenu(withAccount(DEFAULT_MENU, 200))).toBe(false)
  })

  it("folds each section by itself and opens it again", () => {
    const two = foldedOrNot(foldedOrNot(DEFAULT_MENU, "build"), "work")
    expect(two.folded).toEqual(["build", "work"])
    expect(foldedOrNot(two, "build").folded).toEqual(["work"])
    expect([isDefaultMenu(DEFAULT_MENU), isDefaultMenu(two), isDefaultMenu(withWidth(DEFAULT_MENU, 300))])
      .toEqual([true, false, false])
  })

  it("comes back as it was kept, and as it first was when that cannot be read", () => {
    const own = foldedOrNot(foldedOrNot(withAccount(withWidth(DEFAULT_MENU, 300), 90), "govern"), "account")
    expect(menuOf(JSON.parse(JSON.stringify(own)))).toEqual(own)
    expect(menuOf({ ...own, width: 9000, account: 1 })).toMatchObject({ width: 480, account: 48 })
    for (const kept of [
      null,
      300,
      {},
      { ...own, folded: ["elsewhere"] },
      { ...own, width: NaN },
      { ...own, account: Infinity }
    ]) {
      expect(menuOf(kept)).toEqual(DEFAULT_MENU)
    }
  })
})
