import { InstalledEntrySchema, type Manifest, ManifestSchema, type McpTool } from "@agent-platform/arc-mcp"
import { type Args, ArgsSchema, core, type ToolDescriptor } from "@agent-platform/arc-runtime"
import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { messageOf, refuse } from "./errors"
import { exists, TODO } from "./pack"

// A tool as its author has it: a folder with the code, what an agent may see of it, and what it needs to run. It becomes
// a catalog entry once its image is pinned. What is asked of the files here is what the platform asks of an entry
// (arc-mcp's own schemas), and a little more: a tool of one's own takes tokens, and shows by example what it answers.

const { config: _config, image: _image, seed: _seed, ...entryFields } = InstalledEntrySchema.fields

/** A catalog entry without its image, which is pinned later. */
export const ToolEntrySchema = Schema.Struct({ ...entryFields, auth: Schema.Literal("oidc") })
export type ToolEntry = typeof ToolEntrySchema.Type

const ExampleSchema = Schema.Struct({
  /** The tool's name in manifest.json. */
  tool: Schema.NonEmptyString,
  arguments: ArgsSchema,
  /** What the agent is given for it, whole. */
  answer: Schema.Record(Schema.String, Schema.Unknown)
})
export type Example = typeof ExampleSchema.Type

export interface Tool {
  readonly folder: string
  readonly entry: ToolEntry
  readonly manifest: Manifest
  readonly examples: readonly Example[]
}

const strict = { errors: "all", onExcessProperty: "error" } as const

const mustBeTool = (folder: string) =>
  Effect.gen(function*() {
    if (!(yield* exists(join(folder, "entry.json"))) || !(yield* exists(join(folder, "Dockerfile")))) {
      return yield* refuse(`${folder} holds no entry.json and Dockerfile: name the folder of a tool, or start one`)
    }
  })

/** One file read as what it must be, or what is wrong with it. */
const part = <A>(folder: string, file: string, schema: Schema.Codec<A, unknown>) =>
  Effect.tryPromise({
    try: async () => JSON.parse(await readFile(join(folder, file), "utf8")) as unknown,
    catch: (e) => messageOf(e)
  }).pipe(
    Effect.flatMap((json) => {
      const open = unfinished(json)
      return open === undefined
        ? Effect.mapError(Schema.decodeUnknownEffect(schema, strict)(json), (e) => e.message)
        : Effect.fail(open)
    }),
    Effect.match({
      onFailure: (why) => ({ value: undefined, problems: [`${file}: ${why.replaceAll("\n", "\n  ")}`] }),
      onSuccess: (value) => ({ value, problems: [] as string[] })
    })
  )

const DECIDED = {
  sideEffect: "\"read\", or \"write\" if a call changes anything",
  classification: "\"public\", \"internal\", \"confidential\" or \"restricted\", for the most private thing it answers",
  capability: "what an agent must be allowed to do to be given it, such as \"billing.read\"",
  description: "what it is for, as the model reads it when it chooses a tool"
} as const

/** What a draft leaves to a person. Said on its own: a wall of format errors would bury it. */
const unfinished = (json: unknown): string | undefined => {
  const tools = (json as { tools?: unknown } | null)?.tools
  if (!Array.isArray(tools)) return undefined
  const open = (tools as Array<Record<string, unknown>>).flatMap((t) =>
    Object.entries(DECIDED).filter(([field]) => t?.[field] === TODO).map(([field, meaning]) =>
      `- ${String(t["name"])}: ${field} is yours to decide: ${meaning}`
    )
  )
  return open.length === 0 ? undefined : ["not finished:", ...open].join("\n")
}

/** What the files must agree on. */
const together = (folder: string, entry: ToolEntry, manifest: Manifest): string[] => [
  ...(entry.id === basename(folder)
    ? []
    : [`entry.json: the id is ${entry.id}, and the folder is named ${basename(folder)}`]),
  ...(manifest.server.id === entry.id && manifest.server.name === entry.id ? [] : [
    `manifest.json: the server's id and name must both be ${entry.id}, as in entry.json`
  ]),
  ...(manifest.server.version === entry.version ? [] : [
    `manifest.json: it is for version ${manifest.server.version}, and entry.json says ${entry.version}`
  ]),
  ...(entry.network === "platform"
    ? ["entry.json: a tool of one's own does not get the platform's own network, where its database is"]
    : [])
]

const describes = ({ name, description, sideEffect, classification, capability, parameters }: McpTool) =>
  ({ name, description, sideEffect, classification, capability, parameters }) satisfies ToolDescriptor

const examplesOf = (manifest: Manifest, examples: readonly Example[]) =>
  Effect.gen(function*() {
    const problems: string[] = []
    for (const [i, x] of examples.entries()) {
      const tool = manifest.tools.find((t) => t.name === x.tool)
      if (!tool) {
        problems.push(`examples.json: example ${i + 1} calls ${x.tool}, which manifest.json does not have`)
        continue
      }
      const wrong = yield* core.checkArgs(describes(tool), x.arguments as Args).pipe(
        Effect.match({ onFailure: (e) => e.reason, onSuccess: () => undefined })
      )
      if (wrong) problems.push(`examples.json: example ${i + 1}, of ${x.tool}: ${wrong}`)
    }
    const shown = new Set(examples.map((x) => x.tool))
    return [
      ...problems,
      ...manifest.tools.filter((t) => !shown.has(t.name)).map((t) =>
        `examples.json: no example of ${t.name}: give a call and the answer it must have`
      )
    ]
  })

const listed = (folder: string, problems: readonly string[]) =>
  [
    `${basename(folder)} is not ready. ${problems.length === 1 ? "One problem" : `${problems.length} problems`}:`,
    ...problems.map((p) => `- ${p.replaceAll("\n", "\n  ")}`)
  ].join("\n")
export const refuseTool = (folder: string, problems: readonly string[]) => refuse(listed(folder, problems))

/** What of a tool can be read before its manifest exists: enough to build and start it. */
export const readEntry = (folder: string) =>
  Effect.gen(function*() {
    yield* mustBeTool(folder)
    const { problems, value } = yield* part(folder, "entry.json", ToolEntrySchema)
    return value ?? (yield* refuseTool(folder, problems))
  })

/** The tool in a folder, or everything that is wrong with its files. */
export const readTool = (folder: string) =>
  Effect.gen(function*() {
    yield* mustBeTool(folder)
    const entry = yield* part(folder, "entry.json", ToolEntrySchema)
    const manifest = yield* part(folder, "manifest.json", ManifestSchema)
    const examples = yield* part(folder, "examples.json", Schema.Array(ExampleSchema))
    const problems = [
      ...entry.problems,
      ...manifest.problems,
      ...examples.problems,
      ...(entry.value && manifest.value ? together(folder, entry.value, manifest.value) : []),
      ...(manifest.value && examples.value ? yield* examplesOf(manifest.value, examples.value) : [])
    ]
    if (problems.length > 0 || !entry.value || !manifest.value || !examples.value) {
      return yield* refuseTool(folder, problems)
    }
    return { folder, entry: entry.value, manifest: manifest.value, examples: examples.value } satisfies Tool
  })
