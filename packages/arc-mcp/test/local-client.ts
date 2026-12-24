import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { fromJsonSchema } from "@modelcontextprotocol/server"

// The real client's side of `serveLocal`, also for the tests of packages that serve with it.

/** Starts a server as an MCP client does, by its command, and speaks to it until closed. */
export const connectLocal = async (o: { readonly command: string; readonly args: string[]; readonly cwd?: string }) => {
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(new StdioClientTransport(o))
  return client
}

/** Whether a value fits a JSON Schema, by the validator a tool's arguments go through. */
export const fits = async (schema: Readonly<Record<string, unknown>>, value: unknown) =>
  (await fromJsonSchema(schema)["~standard"].validate(value)).issues === undefined
