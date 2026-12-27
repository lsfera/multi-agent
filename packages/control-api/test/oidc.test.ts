import { Effect } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createApp, directoryMapping, discover, groupsMapping, OidcAuthenticator } from "../src"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

const issuer = "http://idp.test"
const clientId = "console"
let server: Server
let jwksUri: string
let key: CryptoKey
let otherKey: CryptoKey

beforeAll(async () => {
  const pair = await generateKeyPair("RS256")
  otherKey = (await generateKeyPair("RS256")).privateKey
  key = pair.privateKey
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }
  server = createServer((_, res) => {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ keys: [jwk] }))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  jwksUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/keys`
})
afterAll(() => {
  server.close()
})

const sign = (claims: Record<string, unknown>, o: { iss?: string; aud?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(o.iss ?? issuer).setAudience(
    o.aud ?? clientId
  )
    .setSubject("sub-1").setIssuedAt().setExpirationTime(o.exp ?? "5m").sign(o.key ?? key)

const authn = (mapping = groupsMapping("email")) => new OidcAuthenticator({ issuer, clientId, jwksUri, mapping })
const check = (a: OidcAuthenticator, token: string) =>
  Effect.runPromise(Effect.result(a.authenticate(`Bearer ${token}`)))
const alice = { email: "alice@acme.test", name: "Alice", groups: ["acme:approver", "acme:operator", "acme:bogus"] }

describe("OIDC authenticator", () => {
  it("accepts a valid token and maps groups to tenant and known roles", async () => {
    const r = await check(authn(), await sign(alice))
    expect(r._tag).toBe("Success")
    if (r._tag === "Success") {
      expect(r.success).toEqual({
        id: "alice@acme.test",
        tenant: "acme",
        roles: ["approver", "operator"],
        displayName: "Alice"
      })
    }
  })

  it.each([
    ["wrong audience", () => sign(alice, { aud: "other" })],
    ["wrong issuer", () => sign(alice, { iss: "http://evil.test" })],
    ["expired", () => sign(alice, { exp: "-1m" })],
    ["signed by another key", () => sign(alice, { key: otherKey })],
    ["no tenant group", () => sign({ ...alice, groups: [] })],
    ["two tenants", () => sign({ ...alice, groups: ["acme:approver", "globex:approver"] })],
    ["no user claim", () => sign({ groups: ["acme:approver"] })]
  ])("rejects: %s", async (_, token) => {
    expect((await check(authn(), await token()))._tag).toBe("Failure")
  })

  it("knows those who run the platform by the group the operator names, which gives them no tenant and no role", async () => {
    const who = async (groups: ReadonlyArray<string>, group?: string) => {
      const r = await check(authn(groupsMapping("email", group)), await sign({ ...alice, groups }))
      return r._tag === "Success" ? r.success : undefined
    }
    const both = ["acme:approver", "platform:team"]
    expect(await who(both, "platform:team")).toMatchObject({ tenant: "acme", roles: ["approver"], installation: true })
    expect(await who(["acme:approver"], "platform:team")).not.toHaveProperty("installation")
    expect(await who(["acme:approver", "staff"])).not.toHaveProperty("installation")
    expect(await who(["platform:team"], "platform:team")).toBeUndefined()
    // Whoever works for no tenant: one of their own, by a group whose role means nothing (docs/hosts.md).
    expect(await who(["platform:staff", "platform-team"], "platform-team"))
      .toMatchObject({ tenant: "platform", roles: [], installation: true })
    // Without the setting it is a second tenant's group like any other.
    expect(await who(both)).toBeUndefined()
  })

  it("rejects missing and malformed headers", async () => {
    const a = authn()
    expect((await Effect.runPromise(Effect.result(a.authenticate(undefined))))._tag).toBe("Failure")
    expect((await check(a, "not-a-jwt"))._tag).toBe("Failure")
  })

  it("directory mapping admits only listed users and validates the file", async () => {
    const mapping = await Effect.runPromise(
      directoryMapping({ "alice@acme.test": { tenant: "acme", roles: ["approver"] } })
    )
    const a = authn(mapping)
    expect((await check(a, await sign(alice)))._tag).toBe("Success")
    expect((await check(a, await sign({ ...alice, email: "mallory@acme.test" })))._tag).toBe("Failure")
    const groups = { "alice@acme.test": { tenant: "acme", roles: [], groups: ["platform-team"] } }
    for (
      const [group, installation] of [["platform-team", true], ["staff", undefined], [undefined, undefined]] as const
    ) {
      const b = authn(await Effect.runPromise(directoryMapping(groups, "email", group)))
      const r = await check(b, await sign(alice))
      expect(r._tag === "Success" && r.success.installation, String(group)).toBe(installation)
    }
    expect((await Effect.runPromise(Effect.result(directoryMapping({ x: { tenant: "acme", roles: ["root"] } }))))._tag)
      .toBe("Failure")
  })

  it("protects the API end to end: valid token reaches /api/me, a forged one gets 401", async () => {
    const { store } = await freshStore({ sample: true })
    const app = createApp({ store, auth: authn(), controller: temporal.controller })
    const ok = await app.request("/api/approvals?status=pending", {
      headers: { authorization: `Bearer ${await sign({ ...alice, email: "alice" })}` }
    })
    expect(ok.status).toBe(200)
    expect((await ok.json()).length).toBe(1)
    expect(
      (await app.request("/api/runs", { headers: { authorization: `Bearer ${await sign(alice, { key: otherKey })}` } }))
        .status
    ).toBe(401)
    expect(await (await app.request("/auth/config")).json()).toEqual({ mode: "dev" })
    expect((await app.request("/auth/dev-login", { method: "POST", body: "{}" })).status).toBe(404)
    await app.dispose()
  })
})

describe("identity provider outage", () => {
  // A port nothing listens on: the JWKS fetch is refused, which is an outage, not a bad token.
  const deadJwks = "http://127.0.0.1:9/keys"
  const down = () => new OidcAuthenticator({ issuer, clientId, jwksUri: deadJwks, mapping: groupsMapping("email") })

  it("reports Unavailable, not Unauthenticated, when the keys cannot be fetched", async () => {
    const r = await Effect.runPromise(Effect.result(down().authenticate(`Bearer ${await sign(alice)}`)))
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") expect(r.failure._tag).toBe("Unavailable")
  })

  it("answers 503 (not 401) over HTTP, so an outage is not mistaken for bad logins", async () => {
    const app = createApp({ store: (await freshStore()).store, auth: down(), controller: temporal.controller })
    const headers = { authorization: `Bearer ${await sign(alice)}` }
    expect((await app.request("/api/runs", { headers })).status).toBe(503)
    // The live updates too: a 401 there would sign the person out.
    expect((await app.request("/api/events", { headers })).status).toBe(503)
    expect((await app.request("/api/events", { headers: { authorization: "Bearer not-a-jwt" } })).status).toBe(401)
    await app.dispose()
  })

  it("still answers 401 for a garbage token even when the provider is down", async () => {
    const r = await Effect.runPromise(Effect.result(down().authenticate("Bearer not-a-jwt")))
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") expect(r.failure._tag).toBe("Unauthenticated")
  })

  it("discovery gives up on a hung provider instead of hanging startup", async () => {
    const hung = createServer(() => {/* never answers */})
    await new Promise<void>((r) => hung.listen(0, "127.0.0.1", r))
    const url = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`
    const started = Date.now()
    const r = await Effect.runPromise(Effect.result(discover(url)))
    hung.closeAllConnections()
    hung.close()
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") expect(r.failure._tag).toBe("Unavailable")
    expect(Date.now() - started).toBeLessThan(9_000)
  }, 15_000)
})
