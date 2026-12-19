import { describe, expect, it } from "vitest"
import { matches, paginate, wordsOf } from "./list"

describe("matches", () => {
  it("finds every word, in any case and any order, across the fields", () => {
    expect(matches("REFUND nightly", ["Nightly refund check", "refund-check"])).toBe(true)
    expect(matches("refund stripe", ["Nightly refund check", undefined])).toBe(false)
  })
  it("matches everything when nothing is typed", () => {
    expect(matches("   ", ["x"])).toBe(true)
    expect(wordsOf("  a   b ")).toEqual(["a", "b"])
  })
})

describe("paginate", () => {
  const all = Array.from({ length: 23 }, (_, i) => i)
  it("cuts pages of the size asked and says where it is", () => {
    const p = paginate(all, 1, 10)
    expect(p.items).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    expect([p.page, p.pageCount, p.total, p.from, p.to]).toEqual([1, 3, 23, 11, 20])
    expect(paginate(all, 2, 10).items).toHaveLength(3)
  })
  it("brings a page out of range back to the nearest one", () => {
    expect(paginate(all, 9, 10).page).toBe(2)
    expect(paginate(all, -4, 10).page).toBe(0)
    expect(paginate(all, Number.NaN, 10).page).toBe(0)
  })
  it("has one empty page for an empty list", () => {
    const p = paginate([], 3, 10)
    expect([p.items.length, p.page, p.pageCount, p.from, p.to]).toEqual([0, 0, 1, 0, 0])
  })
})
