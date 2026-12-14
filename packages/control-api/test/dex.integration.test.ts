import { startDex } from "@agent-platform/testing"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { afterAll, describe, expect, it } from "vitest"
import { directoryMapping, discover, OidcAuthenticator } from "../src/index"

// A real identity provider, started for this test with the accounts of the Compose stand-in (deploy/compose/dex.yaml).
const settings = readFileSync(new URL("../../../deploy/compose/dex.yaml", import.meta.url), "utf8")
const dex = await startDex((issuer) => settings.replace(/^issuer: .*$/m, `issuer: ${issuer}`))
afterAll(() => dex.stop())
const issuer = dex.issuer

describe("Dex (real identity provider)", () => {
  const login = async (username: string) => {
    const found = await Effect.runPromise(discover(issuer))
    const res = await fetch(found.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "console",
        username: `${username}@acme.test`,
        password: "password",
        scope: "openid email profile"
      })
    })
    expect(res.status).toBe(200)
    const { id_token } = (await res.json()) as { id_token: string }
    return { found, token: id_token }
  }

  it("verifies a real ID token and maps the user through the dev directory", async () => {
    const { found, token } = await login("dave")
    const directory = JSON.parse(
      readFileSync(new URL("../../../deploy/compose/dev-directory.json", import.meta.url), "utf8")
    ) as unknown
    const mapping = await Effect.runPromise(directoryMapping(directory, "name"))
    const auth = new OidcAuthenticator({ issuer, clientId: "console", jwksUri: found.jwks_uri, mapping })
    const user = await Effect.runPromise(auth.authenticate(`Bearer ${token}`))
    expect(user).toMatchObject({ id: "dave", tenant: "acme", roles: ["approver", "operator"] })
  })
})
