import { startDex } from "@agent-platform/testing"
import { readFileSync } from "node:fs"
import { afterAll, describe, expect, it } from "vitest"
import { clientCredentials } from "../src/oauth"

// A real issuer: Dex, with the settings of the Compose stand-in for MCP tokens (deploy/compose/dex-mcp.yaml, client
// credentials only) and the one client these tests use. The clock is the only thing handed in, to skip the minutes.
const settings = readFileSync(new URL("../../../deploy/compose/dex-mcp.yaml", import.meta.url), "utf8")
const CLIENT = "mcp-kb-acme"
const SECRET = "s:ecret"
const configured = (issuer: string) =>
  settings
    .replace(/^issuer: .*$/m, `issuer: ${issuer}`)
    .replace("0.0.0.0:5557", "0.0.0.0:5556")
    .replace(
      /^staticClients:[\s\S]*/m,
      `staticClients:\n  - id: ${CLIENT}\n    name: kb for acme\n    secret: ${JSON.stringify(SECRET)}`
    )

const dex = await startDex(configured)
// The same server, but its settings name another issuer: what a misdirected address looks like.
const misnamed = await startDex(() => configured("http://elsewhere.test/dex"))
afterAll(async () => {
  await dex.stop()
  await misnamed.stop()
})

/** The real `fetch`, remembering what it was asked. */
const watched = () => {
  const requests: Array<{ url: string; init: RequestInit }> = []
  const fetched = ((url: unknown, init: RequestInit) => {
    requests.push({ url: String(url), init })
    return fetch(url as string, init)
  }) as typeof globalThis.fetch
  return { requests, fetch: fetched, tokens: () => requests.filter((r) => r.init.method === "POST").length }
}

const client = (w: ReturnType<typeof watched>, o: { issuer?: string; secret?: string; now?: () => number } = {}) =>
  clientCredentials({
    issuer: o.issuer ?? dex.issuer,
    clientId: CLIENT,
    clientSecret: o.secret ?? SECRET,
    fetch: w.fetch,
    now: o.now ?? (() => 0)
  })

describe("client credentials, against a real issuer", () => {
  it("asks once, shares the token and renews it before it runs out", async () => {
    const w = watched()
    let time = 0
    const auth = client(w, { now: () => time })
    const [a, b] = await Promise.all([auth.token(), auth.token()])
    expect(a).toBe(b)
    expect(w.tokens()).toBe(1) // two callers, one request
    time = 830_000 // the tokens live 15 minutes; one is renewed a minute before
    expect(await auth.token()).toBe(a)
    expect(w.tokens()).toBe(1)
    time = 845_000
    await auth.token()
    expect(w.tokens()).toBe(2)
  })

  it("gets a new token after the server refused one", async () => {
    const w = watched()
    const auth = client(w)
    await auth.token()
    await auth.onUnauthorized()
    await auth.token()
    expect(w.tokens()).toBe(2)
  })

  it("sends the secret only to the token endpoint, encoded, and follows no redirect", async () => {
    const w = watched()
    expect(await client(w).token()).toMatch(/^eyJ/) // a real signed token: the issuer took the encoded secret
    const [discovery, token] = w.requests
    expect(discovery!.init.headers).toBeUndefined()
    expect(token!.url).toBe(`${dex.issuer}/token`)
    expect(token!.init.redirect).toBe("error")
    const header = (token!.init.headers as Record<string, string>).authorization!
    expect(Buffer.from(header.slice(6), "base64").toString()).toBe("mcp-kb-acme:s%3Aecret")
  })

  it("fails without the issuer's text, and tries again next time", async () => {
    const auth = client(watched(), { secret: "not-the-secret" })
    await expect(auth.token()).rejects.toThrow(/^token issuer returned 401$/)
    await expect(auth.token()).rejects.toThrow(/401/)
  })

  it("refuses an issuer that names itself differently", async () => {
    const w = watched()
    await expect(client(w, { issuer: misnamed.issuer }).token()).rejects.toThrow(/differently/)
    expect(w.tokens()).toBe(0) // the secret was not sent
  })
})
