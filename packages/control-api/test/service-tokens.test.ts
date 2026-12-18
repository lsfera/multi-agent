import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { MissingServiceTokens, parseIngestTokens, resolveServiceTokens } from "../src/edge/service-tokens"

const some = Option.some
const none = Option.none<string>()
const resolve = (o: { oidc: boolean; ingest?: string; tokens?: string; installer?: string }) =>
  resolveServiceTokens({
    oidc: o.oidc,
    ingest: Option.fromUndefinedOr(o.ingest),
    ingestTokens: Option.fromUndefinedOr(o.tokens),
    installer: Option.fromUndefinedOr(o.installer)
  })
const missingOf = (out: unknown) => {
  expect(out).toBeInstanceOf(MissingServiceTokens)
  return (out as MissingServiceTokens).missing
}

describe("service tokens", () => {
  it("uses the development defaults with dev login: one credential tied to no tenant", () => {
    expect(resolve({ oidc: false })).toEqual({ ingest: "dev-ingest", ingestTokens: {}, installer: "dev-installer" })
  })

  it("uses configured values with dev login, and a credential per tenant besides", () => {
    expect(resolve({ oidc: false, ingest: "a", tokens: "acme=x, globex=y" })).toEqual({
      ingest: "a",
      ingestTokens: { acme: "x", globex: "y" },
      installer: "dev-installer"
    })
  })

  it("with OIDC has only per-tenant credentials: the one tied to no tenant is not mounted", () => {
    expect(resolve({ oidc: true, ingest: "a", tokens: "acme=x", installer: "b" })).toEqual({
      ingest: undefined,
      ingestTokens: { acme: "x" },
      installer: "b"
    })
  })

  it("refuses OIDC without the installer token or per-tenant credentials, naming what is missing", () => {
    expect(missingOf(resolve({ oidc: true, tokens: "acme=x" }))).toEqual(["INSTALLER_TOKEN"])
    expect(missingOf(resolve({ oidc: true, installer: "b" }))).toEqual(["INGEST_TOKENS"])
    // the single token is not enough there
    expect(missingOf(resolve({ oidc: true, ingest: "a", installer: "b" }))).toEqual(["INGEST_TOKENS"])
    expect(missingOf(resolve({ oidc: true }))).toEqual(["INGEST_TOKENS", "INSTALLER_TOKEN"])
    expect((resolve({ oidc: true }) as MissingServiceTokens).message).toContain("INGEST_TOKENS and INSTALLER_TOKEN")
  })

  it("refuses an empty or development installer token with OIDC", () => {
    expect(missingOf(resolve({ oidc: true, tokens: "acme=x", installer: "  " }))).toEqual(["INSTALLER_TOKEN"])
    expect(missingOf(resolve({ oidc: true, tokens: "acme=x", installer: "dev-installer" }))).toEqual([
      "INSTALLER_TOKEN"
    ])
    // dev login keeps what it is given
    expect(resolve({ oidc: false, installer: "dev-installer" })).toMatchObject({ installer: "dev-installer" })
  })

  it("refuses credentials that are malformed, public or shared, in either mode", () => {
    for (const bad of ["acme", "=x", "acme=", "acme=x,acme=y", "acme=x,globex=x", "acme=dev-ingest", ",,"]) {
      expect(parseIngestTokens(bad), bad).toBeUndefined()
      expect(missingOf(resolve({ oidc: false, tokens: bad })), bad).toEqual(["INGEST_TOKENS"])
    }
  })
})
