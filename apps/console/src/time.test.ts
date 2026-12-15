import { describe, expect, it } from "vitest"
import { ago } from "./time"

const now = Date.parse("2026-12-15T12:00:00Z")
const before = (ms: number) => new Date(now - ms).toISOString()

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
