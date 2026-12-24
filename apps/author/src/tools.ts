import { type LocalServer, type LocalTool } from "@agent-platform/arc-mcp/local"
import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { addApi, readApi } from "./api"
import { AuthorError, files } from "./errors"
import { asRead, formatOf, PARTS } from "./format"
import { checkPack, newPack, zipPack } from "./pack"

// What an AI assistant is offered: the same things the command does, each with what the assistant must know to use it.
// Nothing here reaches a platform or the network: it reads and writes the author's own folders.

/** The one text on how to write an agent, wherever it is asked for: Claude Code reads the same file as a skill. */
const guide = new URL("../../../.claude/skills/write-agent/SKILL.md", import.meta.url).pathname
export const readGuide = Effect.map(
  files("cannot read the guide", () => readFile(guide, "utf8")),
  // The front matter tells Claude Code when to read it.
  (text) => text.replace(/^---\n[\s\S]*?\n---\n+/, "")
)

/** Paths are the caller's: pnpm runs this in the repository's root, and INIT_CWD is where the command was typed. */
export const pathOf = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)

const Folder = Schema.String.annotate({
  description:
    "The pack's folder, whose name is the pack's id. An absolute path, or one from where the assistant works."
})

type Input = Schema.Struct<Schema.Struct.Fields> & Schema.Decoder<unknown>
interface Tool {
  readonly name: string
  readonly description: string
  readonly input: Input
  readonly changes: boolean
  readonly run: (args: never) => Effect.Effect<string, AuthorError>
}
const tool = <S extends Input>(
  t: Omit<Tool, "input" | "run"> & {
    readonly input: S
    readonly run: (args: S["Type"]) => Effect.Effect<string, AuthorError>
  }
): Tool => t as unknown as Tool

const TOOLS: readonly Tool[] = [
  tool({
    name: "how_to_write_an_agent",
    description: "Read this first: how an agent for this platform is written, step by step, and what makes a good one.",
    input: Schema.Struct({}),
    changes: false,
    run: () => readGuide
  }),
  tool({
    name: "new_pack",
    description:
      "Start a pack: writes a small one that is sound and really runs, to change into what is wanted. The folder must be new or empty.",
    input: Schema.Struct({ folder: Folder }),
    changes: true,
    run: ({ folder }) => newPack(pathOf(folder))
  }),
  tool({
    name: "check_pack",
    description:
      "Read a pack exactly as the platform will. Says everything that is wrong at once, or what the pack does: which agent reads or changes what, what a person approves, what a tenant must have. Use it after every change.",
    input: Schema.Struct({ folder: Folder }),
    changes: false,
    run: ({ folder }) => checkPack(pathOf(folder))
  }),
  tool({
    name: "read_api",
    description:
      "Read an OpenAPI 3 document (JSON): which operations can be an agent's tools, and which cannot and why. Name operations to see everything they take.",
    input: Schema.Struct({
      document: Schema.String.annotate({ description: "The path of the document's file" }),
      find: Schema.optional(Schema.String.annotate({ description: "Words to narrow a long document by" })),
      operations: Schema.optional(
        Schema.Array(Schema.String).annotate({ description: "Ids of operations to see in full" })
      )
    }),
    changes: false,
    run: ({ document, find, operations }) => readApi(pathOf(document), { find, operations })
  }),
  tool({
    name: "add_api",
    description:
      "Write a pack's two files for one API: the operations you choose, as tools, and only the part of the document they need. Choose the few the agent needs.",
    input: Schema.Struct({
      folder: Folder,
      id: Schema.String.annotate({ description: "The API's id in the pack; its tools are named <id>.<operation>" }),
      document: Schema.String.annotate({ description: "The path of the OpenAPI document" }),
      operations: Schema.Array(Schema.String),
      address: Schema.optional(
        Schema.String.annotate({ description: "Where the API is, when the document does not say or says it wrong" })
      )
    }),
    changes: true,
    run: ({ document, folder, ...rest }) => addApi(pathOf(folder), { ...rest, document: pathOf(document) })
  }),
  tool({
    name: "format",
    description: "The format of one kind of file of a pack, as the platform reads it (JSON Schema).",
    input: Schema.Struct({ part: Schema.Literals(PARTS) }),
    changes: false,
    run: ({ part }) => Effect.sync(() => formatOf(part))
  }),
  tool({
    name: "zip_pack",
    description: "Write a sound pack as one zip file, which a tenant admin uploads on the console's Packs page.",
    input: Schema.Struct({
      folder: Folder,
      out: Schema.optional(Schema.String.annotate({ description: "The file to write; beside the folder unless given" }))
    }),
    changes: true,
    run: ({ folder, out }) => zipPack(pathOf(folder), out === undefined ? undefined : pathOf(out))
  })
]

const INSTRUCTIONS =
  "Helps write an agent for this platform: a folder of JSON and Markdown (an agent pack), no code. Call "
  + "how_to_write_an_agent before anything else. Check the pack after every change: what check_pack accepts, the platform "
  + "accepts. Nothing here installs or runs anything."

/** The kit as an MCP server. `run` is given by the edge, where effects are run. */
export const authorServer = (
  run: (e: Effect.Effect<string, AuthorError>) => Promise<{ readonly text: string; readonly failed: boolean }>
): LocalServer => ({
  name: "agent-author",
  version: "1.0.0",
  instructions: INSTRUCTIONS,
  tools: TOOLS.map((t): LocalTool => ({
    name: t.name,
    description: t.description,
    inputSchema: {
      type: "object",
      // A tool that takes nothing has no fields to describe.
      properties: {},
      additionalProperties: false,
      ...(Object.keys(t.input.fields).length > 0 ? asRead(Schema.toJsonSchemaDocument(t.input).schema) as object : {})
    },
    changes: t.changes,
    run: (args) =>
      run(
        Schema.decodeUnknownEffect(t.input)(args).pipe(
          Effect.mapError((e) => new AuthorError({ reason: e.message })),
          Effect.flatMap((decoded) => t.run(decoded as never))
        )
      )
  }))
})
