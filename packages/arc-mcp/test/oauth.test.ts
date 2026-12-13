import { describe, expect, it } from "vitest"
import { clientCredentials } from "../src/oauth"

const issuer = "http://issuer.test/dex"

/** An issuer that numbers its tokens and remembers what it was asked. */
const fakeIssuer = (options: { expiresIn?: number; named?: string; status?: number } = {}) => {
  const requests: Array<{ url: string; init: RequestInit }> = []
  let issued = 0
  const fetch = (async (url: unknown, init: RequestInit) => {
    requests.push({ url: String(url), init })
    if (String(url).endsWith("openid-configuration")) {
      return Response.json({ issuer: options.named ?? issuer, token_endpoint: `${issuer}/token` })
    }
    if (options.status) return new Response("SENSITIVE-ISSUER-TEXT", { status: options.status })
    return Response.json({ access_token: `t${++issued}`, expires_in: options.expiresIn ?? 600 })
  }) as typeof globalThis.fetch
  return { requests, fetch, issued: () => issued }
}

const client = (i: ReturnType<typeof fakeIssuer>, now = () => 0) =>
  clientCredentials({ issuer, clientId: "mcp-kb-acme", clientSecret: "s:ecret", fetch: i.fetch, now })

describe("client credentials", () => {
  it("asks once, shares the token and renews it before it runs out", async () => {
    const i = fakeIssuer()
    let time = 0
    const auth = client(i, () => time)
    expect(await Promise.all([auth.token(), auth.token()])).toEqual(["t1", "t1"])
    time = 530_000
    expect(await auth.token()).toBe("t1")
    time = 545_000
    expect(await auth.token()).toBe("t2")
  })

  it("gets a new token after the server refused one", async () => {
    const auth = client(fakeIssuer())
    expect(await auth.token()).toBe("t1")
    await auth.onUnauthorized()
    expect(await auth.token()).toBe("t2")
  })

  it("sends the secret only to the token endpoint, encoded, and follows no redirect", async () => {
    const i = fakeIssuer()
    await client(i).token()
    const [discovery, token] = i.requests
    expect(discovery!.init.headers).toBeUndefined()
    expect(token!.init.redirect).toBe("error")
    const header = (token!.init.headers as Record<string, string>).authorization!
    expect(Buffer.from(header.slice(6), "base64").toString()).toBe("mcp-kb-acme:s%3Aecret")
  })

  it("fails without the issuer's text, and tries again next time", async () => {
    const auth = client(fakeIssuer({ status: 401 }))
    await expect(auth.token()).rejects.toThrow(/^token issuer returned 401$/)
    await expect(auth.token()).rejects.toThrow(/401/)
  })

  it("refuses an issuer that names itself differently", async () => {
    const i = fakeIssuer({ named: "http://elsewhere.test" })
    await expect(client(i).token()).rejects.toThrow(/differently/)
    expect(i.issued()).toBe(0)
  })
})
