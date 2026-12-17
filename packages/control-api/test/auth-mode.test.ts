import { describe, expect, it } from "vitest"
import { authMode, NoSignIn } from "../src/auth"

describe("how people sign in", () => {
  it("is OIDC with an issuer, whatever else says dev", () => {
    expect(authMode({ issuer: true, mode: undefined })).toBe("oidc")
    expect(authMode({ issuer: true, mode: "dev" })).toBe("oidc")
  })
  it("is the demo accounts only when asked for by name", () => {
    expect(authMode({ issuer: false, mode: "dev" })).toBe("dev")
    for (const mode of [undefined, "", "oidc", "Dev", "development"]) {
      expect(authMode({ issuer: false, mode }), String(mode)).toBeInstanceOf(NoSignIn)
    }
    expect(authMode({ issuer: true, mode: "develop" })).toBeInstanceOf(NoSignIn)
  })
})
