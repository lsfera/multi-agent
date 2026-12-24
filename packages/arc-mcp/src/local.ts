import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"

// An MCP server for the program that started it: over its input and output, with no address, no token and no one else
// who could call it. What it may do is what that program's user may do. (Servers that agents call are in rest/.)

export interface LocalTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** It changes files or something elsewhere: a client may ask its user first. */
  readonly changes: boolean
  /** `failed`: the text says what went wrong, and is shown to the model as any answer is, so it can put it right. */
  readonly run: (args: unknown) => Promise<{ readonly text: string; readonly failed: boolean }>
}

export interface LocalServer {
  readonly name: string
  readonly version: string
  /** What a client's model is told of the server as a whole, before it calls anything. */
  readonly instructions: string
  readonly tools: readonly LocalTool[]
}

/** Serves until the other end closes. Nothing else may write to the standard output meanwhile: it is the protocol's. */
export const serveLocal = (o: LocalServer) =>
  serveStdio(() => {
    const server = new McpServer({ name: o.name, version: o.version }, { instructions: o.instructions })
    for (const tool of o.tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: fromJsonSchema(tool.inputSchema),
          annotations: { readOnlyHint: !tool.changes, destructiveHint: false }
        },
        async (args) => {
          const { failed, text } = await tool.run(args)
          return { content: [{ type: "text" as const, text }], ...(failed ? { isError: true } : {}) }
        }
      )
    }
    return server
  })
