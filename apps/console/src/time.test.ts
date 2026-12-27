import { describe, expect, it } from "vitest"
import { after, ago, within } from "./time"

const now = Date.parse("2026-12-15T12:00:00Z")
const before = (ms: number) => new Date(now - ms).toISOString()

describe("within", () => {
  const to = (ms: number) => new Date(now + ms).toISOString()
  it("says how long there still is, and never more than there is", () => {
    expect(within(to(-5_000), now)).toBe("in the next minute") // up, and not heard yet
    expect(within(to(30_000), now)).toBe("in the next minute")
    expect(within(to(59 * 60_000 + 59_000), now)).toBe("in the next 59 min")
    expect(within(to(119 * 60_000), now)).toBe("in the next 119 min")
    expect(within(to(3 * 3_600_000 - 1_000), now)).toBe("in the next 2 h")
    expect(within(to(47.9 * 3_600_000), now)).toBe("in the next 47 h")
    expect(within(to(7 * 86_400_000), now)).toBe("in the next 7 days")
  })
  it("reads a wait of any length", () => {
    expect(after("2026-12-15T12:00:00Z", 60_000)).toBe("2026-12-15T12:01:00.000Z")
    expect(within(after("2026-12-15T12:00:00Z", Number.MAX_SAFE_INTEGER), now)).toMatch(/^in the next \d+ days$/)
  })
  it("leaves what is not a time as it is", () => {
    expect(within("not a time", now)).toBe("by not a time")
  })
})

describe("ago", () => {
  it("says how long ago, rounded to what a person reads", () => {
    expect(ago(before(10_000), now)).toBe("just now")
    expect(ago(before(-5_000), now)).toBe("just now") // a clock a little ahead
    expect(ago(before(3 * 60_000), now)).toBe("3 min ago")
    expect(ago(before(5 * 3_600_000), now)).toBe("5 h ago")
    expect(ago(before(26 * 3_600_000), now)).toBe("yesterday")
    expect(ago(before(3 * 86_400_000), now)).toBe("3 days ago")
    expect(ago(before(30 * 86_400_000), now)).toBe(new Date(now - 30 * 86_400_000).toLocaleDateString())
  })
  it("leaves what is not a time as it is", () => {
    expect(ago("not a time", now)).toBe("not a time")
  })
})
