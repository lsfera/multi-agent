// A small real MCP server for the tests, over stdio when run as a program and over HTTP through `serveHttp`.
import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"

export const INPUT_SCHEMA = { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
export const SERVER_TEXT = "SENSITIVE-SERVER-TEXT"

const text = (value) => ({ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) })

const factory = (version) => () => {
  const server = new McpServer({ name: "fake", version })
  const tool = (name, handler) =>
    server.registerTool(
      name,
      { description: `${SERVER_TEXT} description`, inputSchema: fromJsonSchema(INPUT_SCHEMA) },
      handler
    )
  tool("search", async ({ query }) => {
    if (query === "boom") return { content: [text(`${SERVER_TEXT} failed`)], isError: true }
    if (query === "slow") await new Promise((r) => setTimeout(r, 1500))
    if (query === "garbage") return { content: [text(`${SERVER_TEXT} not json`)] }
    if (query === "mistyped") return { content: [text({ articleId: 7, title: "x" })] }
    if (query === "huge") return { content: [text({ articleId: "A", title: "x".repeat(40_000) })] }
    if (query === "none") return { content: [] }
    return { content: [text({ articleId: "A-1", title: query, secretColumn: SERVER_TEXT })] }
  })
  tool("env", async () => ({ content: [text(Object.keys(process.env).join(","))] }))
  return server
}

export async function serveHttp({ version = "1.0.0+build.1", token } = {}) {
  const mcp = createMcpHandler(factory(version))
  // How many requests of each JSON-RPC method arrived, so a test can tell a new connection from a reused one.
  const seen = new Map()
  // The Idempotency-Key header of every tool call that arrived.
  const keys = []
  const handle = toNodeHandler({
    fetch: async (request, options) => {
      const body = await request.clone().json().catch(() => undefined)
      const method = typeof body?.method === "string" ? body.method : "other"
      seen.set(method, (seen.get(method) ?? 0) + 1)
      if (method === "tools/call") keys.push(request.headers.get("idempotency-key"))
      return mcp.fetch(request, options)
    }
  })
  // While cut, every request loses its socket, as when the network drops.
  let cut = false
  const http = createServer((req, res) => {
    if (cut) return void req.socket.destroy()
    if (token && req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end()
    void handle(req, res)
  })
  await new Promise((r) => http.listen(0, "127.0.0.1", r))
  return {
    url: `http://127.0.0.1:${http.address().port}/mcp`,
    seen: (method) => seen.get(method) ?? 0,
    keys,
    cut: (on) => {
      cut = on
      if (on) http.closeAllConnections()
    },
    close: () =>
      new Promise((r) => {
        http.closeAllConnections()
        http.close(r)
      })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) serveStdio(factory("1.0.0"))
