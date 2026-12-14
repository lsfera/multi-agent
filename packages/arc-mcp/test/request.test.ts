import { describe, expect, it } from "vitest"
import { formOf, keepOf, nest, scaled, segmentsOf } from "../src"

describe("a request body from values at their fields", () => {
  it("reads a field as names and list positions, and refuses the rest", () => {
    expect(segmentsOf("line_items[0][price_data][unit_amount]")).toEqual(["line_items", 0, "price_data", "unit_amount"])
    expect(segmentsOf("mode")).toEqual(["mode"])
    for (const bad of ["", "a[", "a[01]", "a.b", "a[b c]", "__proto__", "a[constructor]", "a[prototype][x]"]) {
      expect(segmentsOf(bad), bad).toBeUndefined()
    }
  })

  it("nests values as JSON, and refuses two values for one field, a field that is also a group, and a gap", () => {
    expect(nest([["mode", "payment"], ["line_items[0][quantity]", 1], ["line_items[0][price_data][currency]", "usd"]]))
      .toEqual({
        ok: true,
        body: { mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "usd" } }] }
      })
    expect(nest([["a", 1], ["a", 2]])).toEqual({ ok: false, reason: "two values for a" })
    expect(nest([["a", 1], ["a[b]", 2]])).toMatchObject({ ok: false })
    expect(nest([["a[b]", 1], ["a[0]", 2]])).toMatchObject({ ok: false })
    expect(nest([["a[1]", 1]])).toEqual({ ok: false, reason: "a list has a gap: its positions must start at 0" })
  })

  it("form encodes each value under its field, as Stripe reads it", () => {
    expect(
      new URLSearchParams(formOf([["mode", "payment"], ["line_items[0][quantity]", 1], ["paid", false]])).toString()
    )
      .toBe("mode=payment&line_items%5B0%5D%5Bquantity%5D=1&paid=false")
  })

  it("scales an amount to whole cents, and refuses a fraction of a cent", () => {
    expect(scaled(212, 100)).toBe(21200)
    expect(scaled(19.99, 100)).toBe(1999)
    expect(scaled(19.999, 100)).toBeUndefined()
    expect(scaled(3.5, undefined)).toBe(3.5)
  })

  it("keeps only the fields named, from a JSON object", () => {
    const answer = JSON.stringify({ id: "cs_1", url: "https://pay/1", customer: { email: "a@b.c" }, big: "x" })
    expect(keepOf(answer, ["id", "url", "customer.email", "absent"])).toEqual({
      id: "cs_1",
      url: "https://pay/1",
      "customer.email": "a@b.c"
    })
    expect(keepOf("[1,2]", ["id"])).toBeUndefined()
    expect(keepOf("not json", ["id"])).toBeUndefined()
  })
})
