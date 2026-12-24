import { createPublicKey, verify } from "node:crypto"
import { createServer } from "node:http"

const { MCP_OIDC_AUDIENCE, MCP_OIDC_ISSUER } = process.env
const json = async (url) => (await fetch(url)).json()
const part = (s) => JSON.parse(Buffer.from(s, "base64url").toString())

const isGood = async (header) => {
  try {
    const [head, body, signature] = header.replace(/^Bearer /, "").split(".")
    const { alg, kid } = part(head)
    const claims = part(body)
    const { jwks_uri } = await json(`${MCP_OIDC_ISSUER}/.well-known/openid-configuration`)
    const jwk = (await json(jwks_uri)).keys.find((k) => k.kid === kid)
    const key = createPublicKey({ key: jwk, format: "jwk" })
    return alg === "RS256" &&
      verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))
      && claims.iss === MCP_OIDC_ISSUER && claims.aud === MCP_OIDC_AUDIENCE && claims.exp > Date.now() / 1000
  } catch {
    return false
  }
}

const inputSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
const answers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "word-count", version: "1.0.0" }
  }),
  "tools/list": () => ({ tools: [{ name: "count", description: "Counts the words of a text.", inputSchema }] }),
  "tools/call": ({ arguments: { text }, name }) =>
    name === "count"
      ? { content: [{ type: "text", text: `${text.split(/\s+/).filter(Boolean).length} words` }] }
      : { content: [], isError: true }
}

createServer(async (req, res) => {
  if (!await isGood(req.headers.authorization ?? "")) return res.writeHead(401).end()
  if (req.method !== "POST") return res.writeHead(405).end()
  const chunks = []
  for await (const c of req) chunks.push(c)
  const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
  if (id === undefined) return res.writeHead(202).end()
  const answer = answers[method]
  const said = answer ? { result: answer(params) } : { error: { code: -32601, message: "no such method" } }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...said }))
}).listen(8000)
