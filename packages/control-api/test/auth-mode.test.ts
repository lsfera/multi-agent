import { describe, expect, it } from "vitest"
import { authMode, listenHost, NoSignIn } from "../src/domain/auth"

describe("where the API listens", () => {
  it("is this machine only with the demo accounts, unless API_HOST says otherwise", () => {
    expect(listenHost("dev", undefined)).toBe("127.0.0.1")
    expect(listenHost("dev", "")).toBe("127.0.0.1")
    expect(listenHost("dev", "0.0.0.0")).toBe("0.0.0.0")
    expect(listenHost("oidc", undefined)).toBeUndefined()
    expect(listenHost("oidc", "10.0.0.5")).toBe("10.0.0.5")
  })
})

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
