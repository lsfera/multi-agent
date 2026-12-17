import { describe, expect, it } from "vitest"
import { freeId, slug, titleOf } from "./forms"

describe("what a form starts with", () => {
  it("makes an id of a name", () => {
    expect(slug("Stock helper")).toBe("stock-helper")
    expect(slug("  Réunion: 2027! ")).toBe("reunion-2027")
    expect(slug("!!!")).toBe("")
    expect(slug(`${"a".repeat(39)} b`)).toBe("a".repeat(39))
  })

  it("reads an id as a name", () => {
    expect(titleOf("stock-helper")).toBe("Stock helper")
  })

  it("never offers an id somebody has", () => {
    expect(freeId("assistant", [])).toBe("assistant")
    expect(freeId("assistant", ["assistant", "assistant-2"])).toBe("assistant-3")
    expect(freeId("", ["assistant"])).toBe("")
  })
})
