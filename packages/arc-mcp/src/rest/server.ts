import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { createHash, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import {
  bodyEntries,
  IDEMPOTENCY_HEADER,
  inputSchemaOf,
  type Integration,
  type IntegrationTool,
  isWrite,
  KEY_HEADER,
  SERVER_VERSION
} from "./definition"
import { send } from "./outbound"
import { formOf, keepOf, nest, type Scalar, scaled } from "./request"

// An MCP server over one API integration: it offers the chosen operations and nothing else. It holds no subscription
// key; each call brings its own, which is sent to the API and never returned or logged. A write is only made with the
// call's idempotency key.

export interface RestServerOptions {
  integration: Integration
  /**
   * Who may call: an issuer's tokens, or one fixed token for a server that only its own process calls. Absent in tests
   * and examples; the server's own entrypoint requires the first.
   */
  auth?: { issuer: string; audience: string } | { token: string }
  /** Hosts that may be internal and reached without https. Everything else must be public. */
  internalHosts?: ReadonlySet<string>
  port?: number
  host?: string
}

type Parameter = IntegrationTool["parameters"][number]
const BAD = Symbol("bad")

/** One argument as sent: of its kind, scaled when it is, absent when it may be. `BAD` when it cannot be sent. */
const valueOf = (p: Parameter, args: Record<string, unknown>): Scalar | undefined | typeof BAD => {
  const value = Object.hasOwn(args, p.name) ? args[p.name] : undefined
  if (value === undefined) return p.required ? BAD : undefined
  if (typeof value !== (p.type === "integer" ? "number" : p.type)) return BAD
  if (p.type === "integer" && !Number.isInteger(value)) return BAD
  if (typeof value === "number") return scaled(value, p.scale) ?? BAD
  return value as Scalar
}

/** The request for one call, or nothing when the arguments cannot make a safe one. */
export const urlFor = (baseUrl: string, tool: IntegrationTool, args: Record<string, unknown>): URL | undefined => {
  let path = tool.path
  const query = new URLSearchParams()
  for (const f of tool.fixed ?? []) if (f.in === "query") query.set(f.field, String(f.value))
  for (const p of tool.parameters) {
    if (p.in === "body") continue
    const value = valueOf(p, args)
    if (value === BAD) return undefined
    if (value === undefined) continue
    const text = String(value)
    if (p.in === "query") query.set(p.name, text)
    // "." and ".." survive encoding and would move the request to another path.
    else if (text === "" || text === "." || text === "..") return undefined
    else path = path.replace(`{${p.name}}`, () => encodeURIComponent(text))
  }
  if (path.includes("{")) return undefined
  const url = new URL(baseUrl.replace(/\/+$/, "") + path)
  url.search = query.toString()
  return url
}

/**
 * The body for one call of a write that has one, JSON or form encoded, with the fixed values; nothing when a value it
 * needs is missing or not of its kind.
 */
export const bodyFor = (
  tool: IntegrationTool,
  args: Record<string, unknown>
): { text: string; type: string } | undefined => {
  let bad = false
  const entries = bodyEntries(tool, (p) => {
    const value = valueOf(p, args)
    if (value !== BAD) return value
    bad = true
    return undefined
  })
  if (bad) return undefined
  if (tool.encoding === "form") return { text: formOf(entries), type: "application/x-www-form-urlencoded" }
  const built = nest(entries)
  return built.ok ? { text: JSON.stringify(built.body), type: "application/json" } : undefined
}

const HAS_BODY = new Set(["POST", "PUT", "PATCH"])

/** The header a key goes in, and its value. */
const keyHeader = (subscription: Integration["subscription"], key: string): Record<string, string> =>
  !subscription
    ? {}
    : subscription.scheme === "bearer"
    ? { authorization: `Bearer ${key}` }
    : subscription.scheme === "basic"
    ? { authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}` }
    : { [subscription.header]: key }

/** The answer the model is given: the kept fields only, when the tool keeps some. */
const answerOf = (tool: IntegrationTool, body: string): string | undefined => {
  if (!tool.keep) return body
  const kept = keepOf(body, tool.keep)
  return kept === undefined ? undefined : JSON.stringify(kept)
}

/** What the model may be given at most. A tool that keeps only some fields may read more and cut it down. */
const MAX_ANSWER = 32 * 1024
const MAX_READ = 1024 * 1024

const answer = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  ...(isError ? { isError } : {})
})

const factory = (o: RestServerOptions, key: string | undefined, idempotencyKey: string | undefined) => () => {
  const server = new McpServer({ name: o.integration.id, version: SERVER_VERSION })
  const subscription = o.integration.subscription
  for (const tool of o.integration.tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: fromJsonSchema(inputSchemaOf(tool)) },
      async (args) => {
        if (subscription && !key) return answer("no_key", true)
        const url = urlFor(o.integration.baseUrl, tool, args as Record<string, unknown>)
        const write = isWrite(tool.method)
        const withBody = HAS_BODY.has(tool.method ?? "GET")
        const body = withBody ? bodyFor(tool, args as Record<string, unknown>) : undefined
        if (!url || (withBody && body === undefined)) return answer("bad_arguments", true)
        // Without it a retry would be a second write.
        const once: Record<string, string> | undefined = !write
          ? {}
          : idempotencyKey
          ? { "idempotency-key": idempotencyKey }
          : undefined
        if (once === undefined) return answer("no_idempotency_key", true)
        const sent = key ? keyHeader(subscription, key) : {}
        const headers = { ...sent, ...once }
        const out = await send(url, headers, o.internalHosts ?? new Set(), {
          method: tool.method ?? "GET",
          ...(body ? { body: body.text, type: body.type } : {}),
          maxBytes: tool.keep ? MAX_READ : MAX_ANSWER
        })
        // The status is for a person who tries the API; a run is told only that the call failed.
        if ("failure" in out) return answer([out.failure, out.status].filter(Boolean).join(" "), true)
        const kept = answerOf(tool, out.body)
        if (kept === undefined) return answer("unreadable_answer", true)
        if (Buffer.byteLength(kept) > MAX_ANSWER) return answer("too_large", true)
        // An API may echo the key back, as itself or as it was sent; it must not reach the model or a trace.
        const secrets = key ? [key, ...Object.values(sent).map((v) => v.replace(/^(Bearer|Basic) /, ""))] : []
        return answer(secrets.reduce((text, secret) => text.replaceAll(secret, "[key]"), kept))
      }
    )
  }
  return server
}

const bearer = (request: IncomingMessage) => /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1]

/** Compared as hashes, so neither the length nor the content can be learned from the time it takes. */
const exactly = (expected: string) => {
  const digest = (value: string) => createHash("sha256").update(value).digest()
  const want = digest(expected)
  return async (request: IncomingMessage) => {
    const token = bearer(request)
    return token !== undefined && timingSafeEqual(digest(token), want)
  }
}

const verifier = (auth: { issuer: string; audience: string }) => {
  let keys: ReturnType<typeof createRemoteJWKSet> | undefined
  return async (request: IncomingMessage) => {
    const token = bearer(request)
    if (!token) return false
    try {
      if (!keys) {
        const found = await (await fetch(`${auth.issuer}/.well-known/openid-configuration`, {
          signal: AbortSignal.timeout(3000)
        })).json() as { issuer?: unknown; jwks_uri?: unknown }
        if (found.issuer !== auth.issuer || typeof found.jwks_uri !== "string") return false
        keys = createRemoteJWKSet(new URL(found.jwks_uri))
      }
      await jwtVerify(token, keys, { issuer: auth.issuer, audience: auth.audience })
      return true
    } catch {
      return false
    }
  }
}

export const serveRest = async (o: RestServerOptions) => {
  const allowed = !o.auth ? undefined : "token" in o.auth ? exactly(o.auth.token) : verifier(o.auth)
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== "/mcp") return void response.writeHead(404).end()
    if (allowed && !await allowed(request)) return void response.writeHead(401).end()
    const one = (name: string) => {
      const value = request.headers[name]
      return typeof value === "string" ? value : undefined
    }
    // A handler per request, so one caller's key is never in scope for another's call.
    const handler = createMcpHandler(factory(o, one(KEY_HEADER), one(IDEMPOTENCY_HEADER)))
    await toNodeHandler(handler)(request, response)
  }
  // It runs in a worker's own process, which one answer that cannot be written must not end.
  const server = createServer((request, response) => void answer(request, response).catch(() => response.destroy()))
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, o.host ?? "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
