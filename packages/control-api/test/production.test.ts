import { describe, expect, it } from "vitest"
import { type ProductionSettings, requireProduction } from "../src/edge/production"

const none = { database: false, temporal: false, namespaces: false, credential: false, tls: false }
const all: ProductionSettings = {
  oidc: true,
  sample: false,
  database: true,
  temporal: true,
  namespaces: true,
  credential: true,
  tls: true
}

describe("a deployment with OIDC must have what production needs", () => {
  it("accepts development without any of it", () => {
    expect(requireProduction({ oidc: false, sample: false, ...none })).toBeUndefined()
  })
  it("accepts OIDC with all of it", () => {
    expect(requireProduction(all)).toBeUndefined()
  })
  it("lets sample data stand in (the console's OIDC e2e runs so)", () => {
    expect(requireProduction({ oidc: true, sample: true, ...none })).toBeUndefined()
  })
  it.each([
    [{ database: false }, "DATABASE_URL"],
    [{ temporal: false }, "TEMPORAL_ADDRESS"],
    [{ namespaces: false }, "TEMPORAL_NAMESPACE with {tenant}"],
    [{ credential: false }, "the secret \"temporal\""],
    [{ tls: false }, "TEMPORAL_TLS is off"]
  ])("names the one that is missing: %o", (without, name) => {
    const refused = requireProduction({ ...all, ...without })
    expect(refused?.missing).toHaveLength(1)
    expect(refused?.message).toContain(name)
  })
  it("names all of them at once", () => {
    expect(requireProduction({ ...all, ...none })?.missing).toHaveLength(5)
  })
})
