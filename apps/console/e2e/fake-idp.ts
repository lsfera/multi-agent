// A tiny OpenID Connect provider for the browser e2e test: discovery, JWKS, an authorize page with one button per
// user, and a token endpoint that checks PKCE. It stands in for Dex so the test needs no containers. Test-only.
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"

const port = 5556
const issuer = `http://localhost:${port}`
export const clientId = "console"
const { publicKey, privateKey } = await generateKeyPair("RS256")
const jwk = { ...(await exportJWK(publicKey)), kid: "fake", alg: "RS256", use: "sig" }

const users: Record<string, string[]> = {
  alice: ["acme:approver"],
  dave: ["acme:approver", "acme:operator"],
  nogroups: []
}
const codes = new Map<string, { user: string; challenge: string; nonce: string; redirect: string }>()

const send = (res: import("node:http").ServerResponse, status: number, body: unknown, type = "application/json") => {
  res.writeHead(status, {
    "content-type": type,
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type"
  })
  res.end(typeof body === "string" ? body : JSON.stringify(body))
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", issuer)
  if (req.method === "OPTIONS") return send(res, 204, "")
  if (url.pathname === "/.well-known/openid-configuration") {
    return send(res, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/keys`
    })
  }
  if (url.pathname === "/keys") return send(res, 200, { keys: [jwk] })
  if (url.pathname === "/authorize") {
    const q = url.searchParams
    if (q.get("client_id") !== clientId || q.get("code_challenge_method") !== "S256") {
      return send(res, 400, { error: "bad request" })
    }
    const buttons = Object.keys(users).map((u) => {
      const next = new URLSearchParams({
        user: u,
        state: q.get("state") ?? "",
        nonce: q.get("nonce") ?? "",
        challenge: q.get("code_challenge") ?? "",
        redirect: q.get("redirect_uri") ?? ""
      })
      return `<p><a href="/approve?${next}">Log in as ${u}</a></p>`
    })
    return send(
      res,
      200,
      `<!doctype html><title>Fake IdP</title><h1>Fake identity provider</h1>${buttons.join("")}`,
      "text/html"
    )
  }
  if (url.pathname === "/approve") {
    const q = url.searchParams
    const code = randomUUID()
    codes.set(code, {
      user: q.get("user") ?? "",
      challenge: q.get("challenge") ?? "",
      nonce: q.get("nonce") ?? "",
      redirect: q.get("redirect") ?? ""
    })
    const back = new URL(q.get("redirect") ?? "")
    back.searchParams.set("code", code)
    back.searchParams.set("state", q.get("state") ?? "")
    res.writeHead(302, { location: back.toString() })
    return res.end()
  }
  if (url.pathname === "/token" && req.method === "POST") {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const form = new URLSearchParams(Buffer.concat(chunks).toString())
    const entry = codes.get(form.get("code") ?? "")
    codes.delete(form.get("code") ?? "")
    const verifier = form.get("code_verifier") ?? ""
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    if (
      !entry || challenge !== entry.challenge || form.get("redirect_uri") !== entry.redirect ||
      form.get("client_id") !== clientId
    ) {
      return send(res, 400, { error: "invalid_grant" })
    }
    const idToken = await new SignJWT({ name: entry.user, groups: users[entry.user] ?? [], nonce: entry.nonce })
      .setProtectedHeader({ alg: "RS256", kid: "fake" }).setIssuer(issuer).setAudience(clientId).setSubject(entry.user)
      .setIssuedAt().setExpirationTime("1h").sign(privateKey)
    return send(res, 200, { id_token: idToken, access_token: "unused", token_type: "Bearer" })
  }
  send(res, 404, { error: "not found" })
}).listen(port, () => console.log(`fake idp on :${port}`))
