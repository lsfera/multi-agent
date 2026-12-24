import { catalogRoot } from "@agent-platform/arc-mcp"
import { serveLocal } from "@agent-platform/arc-mcp/local"
import { Cause, Effect, Exit, Schema } from "effect"
import { parseArgs } from "node:util"
import { addApi, readApi } from "./api"
import { AuthorError, messageOf, refuse } from "./errors"
import { formatOf, type Part, PARTS } from "./format"
import { checkPack, newPack, zipPack } from "./pack"
import { checkTool, newTool, type Say, writeDraft } from "./tool"
import { pinTool } from "./tool-pin"
import { authorServer, pathOf, readGuide } from "./tools"

// The author's kit, as a command and as an MCP server (docs/write-agents-with-ai.md).

const USAGE = `author, to write an agent for this platform as a folder (an agent pack)
  new <folder>                      start one that already runs; the folder's name is the pack's id
  check <folder>                    everything that is wrong with it, or what it does and needs
  api <document> [--find <words>]   which operations of an OpenAPI document can be tools
      [--operation <id>]...         all that these take
  add-api <folder> <id> <document>  write the pack's files for an API
      --operation <id>... [--address <url>]
  format <${PARTS.join("|")}>    the format of a file, as JSON Schema
  zip <folder> [--out <file>]       one file, to upload on the console's Packs page
  guide                             how to write a good one, step by step
  mcp                               all of this for an AI assistant, over MCP

A tool of your own, in any language, as a server in an image (needs Docker; docs/write-tools.md)
  new-tool <folder>                 start one in Python that already passes the check
  draft-manifest <folder>           write manifest.json from what the server says about itself
  check-tool <folder> [--writes]    build it, start it as the platform would, and try its examples
  pin-tool <folder> <image>         try an image from a registry the same way, by its digest, and write it
      [--catalog <dir>] [--writes]  into the catalog (mcp-catalog), from which the platform installs it`

const settings = Effect.try({
  try: () =>
    parseArgs({
      allowPositionals: true,
      options: {
        find: { type: "string" },
        operation: { type: "string", multiple: true },
        address: { type: "string" },
        out: { type: "string" },
        writes: { type: "boolean" },
        catalog: { type: "string" }
      }
    }),
  catch: (e) => new AuthorError({ reason: messageOf(e) })
})

const isPart = (v: string | undefined): v is Part => Schema.is(Schema.Literals(PARTS))(v)

/** Beside the answer and not in it: what is being done, while it takes a while. */
const say: Say = (line) => Effect.sync(() => void process.stderr.write(`${line}...\n`))

const TAKEN: Readonly<Record<string, number>> = {
  new: 1,
  check: 1,
  api: 1,
  "add-api": 3,
  format: 1,
  zip: 1,
  guide: 0,
  "new-tool": 1,
  "draft-manifest": 1,
  "check-tool": 1,
  "pin-tool": 2
}

const program = Effect.gen(function*() {
  const { positionals: [command, ...given], values } = yield* settings
  const [first, second, third, ...extra] = given
  const taken = TAKEN[command ?? ""]
  if (taken === undefined) return yield* refuse(command === undefined ? USAGE : `there is no "${command}"\n\n${USAGE}`)
  if (given.length !== taken || extra.length > 0) {
    return yield* refuse(
      `"${command}" takes ${taken === 1 ? "one name" : `${taken} names`}, not ${given.length}\n\n${USAGE}`
    )
  }
  switch (command) {
    case "guide":
      return yield* readGuide
    case "new":
      return yield* newPack(pathOf(first!))
    case "check":
      return yield* checkPack(pathOf(first!))
    case "api":
      return yield* readApi(pathOf(first!), { find: values.find, operations: values.operation })
    case "add-api":
      return yield* addApi(pathOf(first!), {
        id: second!,
        document: pathOf(third!),
        operations: values.operation ?? [],
        address: values.address
      })
    case "format":
      return isPart(first) ? formatOf(first) : yield* refuse(`a pack has no "${first}": ${PARTS.join(", ")}`)
    case "new-tool":
      return yield* newTool(pathOf(first!))
    case "draft-manifest":
      return yield* writeDraft(pathOf(first!), { say })
    case "check-tool":
      return yield* checkTool(pathOf(first!), { say, writes: values.writes ?? false })
    case "pin-tool":
      return yield* pinTool(pathOf(first!), second!, {
        say,
        writes: values.writes ?? false,
        catalog: values.catalog === undefined ? catalogRoot : pathOf(values.catalog)
      })
    default:
      return yield* zipPack(pathOf(first!), values.out === undefined ? undefined : pathOf(values.out))
  }
})

/** A defect is a mistake of the kit's own, and says so rather than look like one of the author's. */
const outcome = (e: Effect.Effect<string, AuthorError>, signal?: AbortSignal) =>
  Effect.runPromiseExit(e, signal ? { signal } : {}).then((exit) => {
    if (Exit.isSuccess(exit)) return { text: exit.value, failed: false }
    if (signal?.aborted) return { text: "stopped", failed: true }
    const error = Cause.squash(exit.cause)
    return { text: error instanceof AuthorError ? error.reason : `the kit failed: ${messageOf(error)}`, failed: true }
  })

if (process.argv[2] === "mcp") {
  serveLocal(authorServer(outcome))
} else {
  // Stopped by hand, it still removes the containers and networks it made.
  const stopped = new AbortController()
  for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => stopped.abort())
  const { failed, text } = await outcome(program, stopped.signal)
  // Written whole before the process ends, also into a pipe.
  await new Promise<void>((done) => (failed ? process.stderr : process.stdout).write(`${text}\n`, () => done()))
  process.exitCode = failed ? 1 : 0
}
