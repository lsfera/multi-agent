import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { MissingServiceTokens, resolveServiceTokens } from "../src/service-tokens"

const some = Option.some
const none = Option.none<string>()

describe("service tokens", () => {
  it("uses the development defaults with dev login", () => {
    expect(resolveServiceTokens({ oidc: false, ingest: none, installer: none })).toEqual({
      ingest: "dev-ingest",
      installer: "dev-installer"
    })
  })

  it("uses configured values in either mode", () => {
    expect(resolveServiceTokens({ oidc: false, ingest: some("a"), installer: none })).toEqual({
      ingest: "a",
      installer: "dev-installer"
    })
    expect(resolveServiceTokens({ oidc: true, ingest: some("a"), installer: some("b") })).toEqual({
      ingest: "a",
      installer: "b"
    })
  })

  it("refuses OIDC without both tokens, naming what is missing", () => {
    for (
      const [ingest, installer, missing] of [
        [none, some("b"), ["INGEST_TOKEN"]],
        [some("a"), none, ["INSTALLER_TOKEN"]],
        [none, none, ["INGEST_TOKEN", "INSTALLER_TOKEN"]]
      ] as const
    ) {
      const out = resolveServiceTokens({ oidc: true, ingest, installer })
      expect(out).toBeInstanceOf(MissingServiceTokens)
      expect((out as MissingServiceTokens).missing).toEqual(missing)
      expect((out as MissingServiceTokens).message).toContain(missing.join(" and "))
    }
  })

  it("refuses OIDC with an empty value or a public development value", () => {
    for (
      const [ingest, installer, missing] of [
        [some(""), some("b"), ["INGEST_TOKEN"]],
        [some("a"), some("  "), ["INSTALLER_TOKEN"]],
        [some("dev-ingest"), some("dev-installer"), ["INGEST_TOKEN", "INSTALLER_TOKEN"]]
      ] as const
    ) {
      const out = resolveServiceTokens({ oidc: true, ingest, installer })
      expect(out).toBeInstanceOf(MissingServiceTokens)
      expect((out as MissingServiceTokens).missing).toEqual(missing)
    }
    // dev login keeps what it is given
    expect(resolveServiceTokens({ oidc: false, ingest: some("dev-ingest"), installer: some("x") })).toEqual({
      ingest: "dev-ingest",
      installer: "x"
    })
  })
})
