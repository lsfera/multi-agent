import { MAX_RESULT_CHARS } from "@agent-platform/arc-llm"
import {
  answerProblem,
  CALL_TIMEOUT_MS,
  confinementOf,
  inspectServer,
  mcpCatalog,
  type McpTool,
  type RawAnswer,
  Slug,
  type WriteLedger
} from "@agent-platform/arc-mcp"
import { Effect, Schema } from "effect"
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { type Bench, buildImage, type Claims, fetchImage, startBench } from "./bench"
import { AuthorError, files, refuse } from "./errors"
import { exists, free, titleOf, TODO } from "./pack"
import { draftManifest } from "./tool-draft"
import { type Example, readEntry, readTool, refuseTool, type Tool, type ToolEntry } from "./tool-folder"

// A tool of one's own: a small server in an image, in any language (docs/write-tools.md). It is started, tried and
// described here. The check treats the image as a closed box: it starts it as the installer would and calls it as a
// worker would, so what passes here works there, whatever is inside.

const starter = new URL("../tool-starter", import.meta.url).pathname
const STARTER_ID = "vat-split"
const STARTER_TITLE = "VAT split"

/** Where the check says what it is doing: building an image can take a while. */
export type Say = (line: string) => Effect.Effect<void>

/** A new tool: a small one that passes the check as it is, to change into what is wanted. */
export const newTool = (folder: string) =>
  Effect.gen(function*() {
    const id = basename(folder)
    if (!Schema.is(Slug)(id)) {
      return yield* refuse(`"${id}" cannot be a tool's id: lower case letters, digits and dashes`)
    }
    yield* free(folder)
    yield* files(`cannot write ${folder}`, async () => {
      await mkdir(folder, { recursive: true })
      await cp(starter, folder, { recursive: true })
      for (const name of await readdir(folder)) {
        const path = join(folder, name)
        const text = await readFile(path, "utf8")
        await writeFile(path, text.replaceAll(STARTER_ID, id).replaceAll(STARTER_TITLE, titleOf(id)))
      }
    })
    return [
      `Started ${id} in ${folder}: a tool that splits an amount into net and VAT, in Python.`,
      "It passes the check as it is. Docker is all you need, not Python.",
      "",
      "1. Write your own function in tool.py, and give it to TOOLS.",
      "2. pnpm author draft-manifest <folder>   writes what the server says about itself into manifest.json",
      "3. Decide in manifest.json what is left at TODO, and put a call and its answer in examples.json.",
      "4. pnpm author check-tool <folder>       tries it as the platform would run it"
    ].join("\n")
  })

// --- trying it

/** Tokens a server must not take, and what each would let in. */
const FORGED: ReadonlyArray<{ readonly what: string; readonly claims?: Claims; readonly stranger?: true }> = [
  { what: "a token that has run out", claims: { expires: -300 } },
  { what: "a token for another tenant's server", claims: { audience: "mcp-another-tenants" } },
  { what: "a token of another issuer", claims: { issuer: "http://somebody.example/dex" } },
  { what: "a token signed with another key", stranger: true }
]

/** What a stranger might send first. The call is of no tool there is: a server that lets it in does nothing. */
const MESSAGES = [
  {
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } }
  },
  { method: "tools/call", params: { name: "none-of-this-name", arguments: {} } }
].map((message) => JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }))
/** The status of a message sent with these credentials, or none when there is no answer. */
const send = (url: string, body: string, authorization?: string) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization === undefined ? {} : { authorization })
      },
      body,
      signal: AbortSignal.timeout(10_000)
    }).then(async (r) => {
      await r.body?.cancel()
      return r.status
    }, () => undefined)
  )

const guarded = (bench: Bench) =>
  Effect.gen(function*() {
    const forged = yield* Effect.forEach(FORGED, ({ claims, stranger, what }) =>
      Effect.map(
        Effect.promise(() => bench.token(claims, stranger ? "a stranger's" : "ours")),
        (token) => ({ what, authorization: `Bearer ${token}` })
      ))
    const problems: string[] = []
    for (
      const { authorization, what } of [
        { what: "no token", authorization: undefined },
        { what: "a token that is made up", authorization: "Bearer made-up" },
        ...forged
      ]
    ) {
      const statuses = yield* Effect.forEach(MESSAGES, (body) => send(bench.url, body, authorization))
      const wrong = statuses.findIndex((s) => s !== 401 && s !== 403)
      if (wrong === -1) continue
      const status = statuses[wrong]
      problems.push(
        status !== undefined && status < 300
          ? `it lets a caller in with ${what}`
          : `a caller with ${what} must be refused with 401, and got ${status ?? "no answer"}`
      )
    }
    return problems
  })

/** For one check: what the platform keeps of writes it must not send twice. */
const ledger = (): WriteLedger => {
  const kept = new Map<string, Record<string, unknown> | undefined>()
  return {
    claim: ({ key }) =>
      Effect.sync(() => {
        const result = kept.get(key)
        if (result) return { state: "done", result }
        if (kept.has(key)) return { state: "pending" }
        kept.set(key, undefined)
        return { state: "claimed" }
      }),
    done: ({ key, result }) => Effect.sync(() => void kept.set(key, result))
  }
}

const secondsOf = (tool: McpTool) => tool.timeoutSeconds ?? CALL_TIMEOUT_MS / 1000
const shown = (v: unknown) => {
  const s = JSON.stringify(v)
  return s.length > 600 ? `${s.slice(0, 600)}…` : s
}
const indented = (text: string) => text.replaceAll("\n", "\n  ")

interface Tried {
  readonly tool: string
  readonly problem?: string
  readonly ms: number
  readonly chars: number
}

/** Makes one call of examples.json as a worker would, and says in the author's words what is wrong with it. */
const tryExample = (
  tool: McpTool,
  example: Example,
  call: (args: Example["arguments"]) => Effect.Effect<Record<string, unknown>, { readonly cause?: unknown }>,
  answered: () => RawAnswer | undefined,
  bench: Bench,
  memoryMb: number
) =>
  Effect.gen(function*() {
    const before = yield* bench.stops
    const written = (yield* bench.logs).length
    const started = Date.now()
    const got = yield* call(example.arguments).pipe(
      Effect.match({
        onFailure: (e) => ({ code: String(e.cause), answer: undefined }),
        onSuccess: (answer) => ({ code: undefined, answer })
      })
    )
    const ms = Date.now() - started
    const said = { tool: tool.name, ms, chars: JSON.stringify(got.answer ?? "").length }
    const asked = `${tool.name} with ${shown(example.arguments)}`
    if (got.answer) {
      return isDeepStrictEqual(got.answer, example.answer) ? said : {
        ...said,
        problem: `${asked} answered something else than examples.json says.\nexpected ${shown(example.answer)}\n`
          + `got      ${shown(got.answer)}`
      }
    }
    if ((yield* bench.stops) > before) {
      yield* bench.back
      return {
        ...said,
        problem:
          `${asked}: the server stopped during the call, and was started again. It crashed, or took more than its `
          + `${memoryMb} MB of memory ("limits" in entry.json asks for more).`
      }
    }
    const why = answered()
    if (got.code === "timeout") {
      return {
        ...said,
        problem: `${asked} took longer than the ${secondsOf(tool)} s a call has. ${
          tool.sideEffect === "write"
            ? "A write cannot have more."
            : `A read may have up to 30: "timeoutSeconds" in manifest.json.`
        }`
      }
    }
    const reason = why ? yield* answerProblem(tool.result, why) : undefined
    // From the start of the call: the error itself comes first, and what was made of it on the way out after it.
    const logs = (yield* bench.logs).slice(written, written + 30).join("\n")
    return {
      ...said,
      problem: `${asked} failed (${got.code}). An agent learns no more than that. ${
        reason ? `The reason: ${reason}` : ""
      }${got.code === "server_error" && logs ? `\nWhat the server wrote:\n  ${indented(logs)}` : ""}`
    }
  })

/** The platform's own words for a server that is not what its manifest says, and what to do about it. */
const notAsReviewed = (reason: string) =>
  reason.startsWith("cannot ")
    ? `the server answered before, and now a worker ${reason}`
    : `the server is not what manifest.json says: ${reason}. If the code is right, run draft-manifest and look at `
      + "what it changed"

const NAMES_MONEY = /amount|price|total|cost|fee|sum$/i

/** What passes and is still worth a second look. */
const advice = (tool: Tool, tried: readonly Tried[], unsaid: readonly string[], writes: boolean): string[] => [
  ...(["publisher", "license", "description"] as const).filter((k) => tool.entry[k].includes(TODO)).map((k) =>
    `entry.json still says ${TODO} for ${k}`
  ),
  ...unsaid.map((name) => `the server also offers ${name}, which manifest.json leaves out: agents are not told of it`),
  ...tool.manifest.tools.flatMap((t) => {
    const money = Object.keys(t.parameters).find((p) => t.parameters[p]!.type === "number" && NAMES_MONEY.test(p))
    const slowest = Math.max(0, ...tried.filter((x) => x.tool === t.name).map((x) => x.ms))
    const longest = Math.max(0, ...tried.filter((x) => x.tool === t.name).map((x) => x.chars))
    return [
      ...(t.sideEffect === "write" && t.amountField === undefined && money
        ? [
          `${t.name} changes something and takes ${money}: if that is money, name it in "amountField", or no limit holds for it`
        ]
        : []),
      ...(t.sideEffect === "write" && !writes
        ? [`${t.name} changes something, so its examples were not run: --writes runs them, for real`]
        : []),
      ...(slowest > secondsOf(t) * 500
        ? [`${t.name} took ${(slowest / 1000).toFixed(1)} s of the ${secondsOf(t)} s it has`]
        : []),
      ...(longest > MAX_RESULT_CHARS
        ? [`${t.name} gave ${longest} characters: a model is shown the first ${MAX_RESULT_CHARS}`]
        : [])
    ]
  })
]

const REACH = {
  closed: "nothing outside: no internet and no database",
  open: "the internet, and whatever else the machine it runs on can reach",
  platform: "the platform's own network"
}
const REPEATS = {
  none: "called at most once, and a doubtful call is left to a person",
  ledger: "sent at most once, as the platform remembers it, and a doubtful one is left to a person"
}

const toolLines = (t: McpTool) => [
  `  ${t.sideEffect === "write" ? "changes" : "reads  "}  ${t.name}(${
    Object.entries(t.parameters).map(([n, p]) => p.required === false ? `${n}?` : n).join(", ")
  }) (${t.classification}, for agents with ${t.capability})`,
  ...(t.sideEffect === "write"
    ? [
      `           a person approves each call${t.amountField ? ` and sees ${t.amountField} as the amount` : ""}; ${
        typeof t.idempotency === "string"
          ? REPEATS[t.idempotency]
          : "repeated safely, by a key the server is given"
      }`
    ]
    : [])
]

const describeTool = (tool: Tool, bench: Bench, tried: readonly Tried[], hints: readonly string[]) => {
  const { cpus, memoryMb, network } = confinementOf({ ...tool.entry, image: "" })
  const secrets = Object.values(tool.entry.secrets)
  const list = (title: string, lines: readonly string[]) => lines.length === 0 ? [] : ["", title, ...lines]
  return [
    `${tool.entry.id} ${tool.entry.version} passes: the platform can run it and call it.`,
    ...list("What agents can be given", tool.manifest.tools.flatMap(toolLines)),
    ...list("How it runs", [
      `  reaches  ${REACH[network]}`,
      `  has      ${memoryMb} MB of memory, ${cpus} of a processor, a disk it cannot write to`,
      `  answered ${(bench.readyMs / 1000).toFixed(1)} s after it was started; ${tried.length} example${
        tried.length === 1 ? "" : "s"
      } right, the slowest in ${(Math.max(0, ...tried.map((x) => x.ms)) / 1000).toFixed(1)} s`,
      "  refuses  callers with no token, or one that is made up, has run out or is for somebody else"
    ]),
    ...list("Secrets it needs", secrets.map((s) => `  ${s.defaultName}: ${s.description}`)),
    ...list("Worth a second look", hints.map((x) => `  - ${x}`))
  ].join("\n")
}

/** Starts the folder's own image, built now, or one that a registry has already. */
const sound = (folder: string, entry: ToolEntry, say: Say, image?: string) =>
  Effect.gen(function*() {
    yield* say(image === undefined ? `building the image of ${entry.id}` : `fetching ${image}`)
    const ready = yield* image === undefined ? buildImage(folder, entry.id) : fetchImage(image)
    yield* say("starting it as the installer would")
    return yield* startBench(entry, ready)
  })

export interface CheckOptions {
  readonly say: Say
  /** Tries the examples that change something too. */
  readonly writes?: boolean
  /** Tries this image, by its digest, instead of building the folder's. */
  readonly image?: string
}

/** Builds a tool, starts it as the platform would, and tries it. Its writes are tried only when that is asked for. */
export const checkTool = (folder: string, { image, say, writes = false }: CheckOptions) =>
  Effect.scoped(Effect.gen(function*() {
    const tool = yield* readTool(folder)
    const { entry, examples, manifest } = tool
    const bench = yield* sound(folder, entry, say, image)
    yield* say("calling it as a worker would")
    const problems = [...yield* guarded(bench)]
    // A stranger's call may have stopped it, which is said above: the rest is tried all the same.
    yield* bench.back

    let last: RawAnswer | undefined
    const connected = yield* mcpCatalog({
      manifest,
      connections: { check: bench.connection },
      secrets: bench.secrets,
      ledger: ledger(),
      onAnswer: (answer) => {
        last = answer
      }
    }).pipe(Effect.match({
      onFailure: (e) => ({ catalog: undefined, reason: e.reason }),
      onSuccess: (catalog) => ({ catalog, reason: "" })
    }))
    if (!connected.catalog) return yield* refuseTool(folder, [...problems, notAsReviewed(connected.reason)])
    const { catalog } = connected

    const tried: Tried[] = []
    const { memoryMb } = confinementOf({ ...entry, image: "" })
    for (const [i, example] of examples.entries()) {
      const t = manifest.tools.find((x) => x.name === example.tool)!
      if (t.sideEffect === "write" && !writes) continue
      last = undefined
      const call = (args: Example["arguments"]) =>
        catalog[t.name]!.impl(args, { tenant: "check", runId: `check-${i}`, idempotencyKey: `check-${i}` })
      const one: Tried = yield* tryExample(t, example, call, () => last, bench, memoryMb)
      tried.push(one)
      if (one.problem !== undefined) problems.push(one.problem)
    }
    if (problems.length > 0) return yield* refuseTool(folder, problems)
    const offered = yield* inspected(entry, bench)
    const unsaid = offered.tools.map((t) => t.name).filter((n) => !manifest.tools.some((t) => t.remoteName === n))
    return describeTool(tool, bench, tried, advice(tool, tried, unsaid, writes))
  }))

const inspected = (entry: ToolEntry, bench: Bench) =>
  inspectServer(entry.id, bench.connection, bench.secrets).pipe(
    Effect.mapError((e) => new AuthorError({ reason: e.message }))
  )

/** Writes manifest.json again from what the running server says, keeping what a person decided. */
export const writeDraft = (folder: string, { say }: { say: Say }) =>
  Effect.scoped(Effect.gen(function*() {
    const entry = yield* readEntry(folder)
    const path = join(folder, "manifest.json")
    const before = (yield* exists(path))
      ? yield* files("cannot read manifest.json", async () => JSON.parse(await readFile(path, "utf8")) as unknown)
      : undefined
    const bench = yield* sound(folder, entry, say)
    const { tools } = yield* inspected(entry, bench)
    if (tools.length === 0) return yield* refuse("the server offers no tool")
    const { manifest, notes, open } = draftManifest(entry, tools, before)
    yield* files("cannot write manifest.json", () => writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`))
    return [
      `Wrote ${path}, from what the server says about itself: ${tools.map((t) => t.name).join(", ")}.`,
      ...notes.map((n) => `- ${n}`),
      ...(open.length === 0 ? [] : [
        `Yours to decide, where it says ${TODO}: ${
          open.join(", ")
        }. Whether a tool changes anything, how private its answers`,
        "are and which agents may have it is never taken from the server."
      ]),
      "Look at what changed, then run check-tool."
    ].join("\n")
  }))
