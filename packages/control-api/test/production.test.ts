import { describe, expect, it } from "vitest"
import { requireProduction } from "../src/edge/production"

describe("a deployment with OIDC must have what production needs", () => {
  it("accepts development without a database or Temporal", () => {
    expect(requireProduction({ oidc: false, database: false, temporal: false, sample: false })).toBeUndefined()
  })
  it("accepts OIDC with both", () => {
    expect(requireProduction({ oidc: true, database: true, temporal: true, sample: false })).toBeUndefined()
  })
  it("lets sample data stand in (the console's OIDC e2e runs so)", () => {
    expect(requireProduction({ oidc: true, database: false, temporal: false, sample: true })).toBeUndefined()
  })
  it("names each one that is missing", () => {
    expect(requireProduction({ oidc: true, database: false, temporal: true, sample: false })?.missing).toEqual([
      "DATABASE_URL"
    ])
    expect(requireProduction({ oidc: true, database: true, temporal: false, sample: false })?.missing).toEqual([
      "TEMPORAL_ADDRESS"
    ])
    const both = requireProduction({ oidc: true, database: false, temporal: false, sample: false })
    expect(both?.missing).toEqual(["DATABASE_URL", "TEMPORAL_ADDRESS"])
    expect(both?.message).toContain("DATABASE_URL and TEMPORAL_ADDRESS")
  })
})
