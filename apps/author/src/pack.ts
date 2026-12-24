import type { AgentSpec } from "@agent-platform/arc-llm"
import { type IntegrationTool, isWrite, Slug } from "@agent-platform/arc-mcp"
import { draftRequest, type Pack, packFromFolder } from "@agent-platform/control-api/authoring"
import { Effect, Schema } from "effect"
import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createZipArchive, ZipEntry } from "node:zlib"
import { AuthorError, files, refuse } from "./errors"

// A pack as its author has it: a folder. It is read and judged by the platform's own code (control-api/authoring), so
// what is sound here is sound there, and a rule that changes there changes here with it.

const starter = new URL("../starter", import.meta.url).pathname
/** The id of everything in the starter: a new pack's own id takes its place. */
const STARTER_ID = "holiday-desk"
/** What the console takes as one file (edge/app.ts). */
const MAX_ZIP = 1024 * 1024
/** Written where an author still has to say something. */
export const TODO = "TODO"

export const exists = (path: string) => Effect.promise(() => stat(path).then(() => true, () => false))

/** Asked first: a folder that is no pack may be any folder at all, and is not read through to find that out. */
export const mustBePack = (folder: string) =>
  Effect.gen(function*() {
    if (!(yield* exists(join(folder, "pack.json")))) {
      return yield* refuse(`${folder} holds no pack.json: name the folder of a pack, or start one`)
    }
  })

/** The pack in a folder, or everything that is wrong with it. */
export const readPack = (folder: string) =>
  Effect.gen(function*() {
    yield* mustBePack(folder)
    return yield* packFromFolder(dirname(folder), basename(folder)).pipe(
      Effect.mapError(({ problems, reason }) => {
        const all = problems ?? [reason]
        return new AuthorError({
          reason: [
            `${basename(folder)} is not sound yet. ${all.length === 1 ? "One problem" : `${all.length} problems`}:`,
            ...all.map((p) => `- ${p.replaceAll("\n", "\n  ")}`)
          ].join("\n")
        })
      })
    )
  })

const toolsOf = (pack: Pack) =>
  Effect.forEach(pack.integrations, (i) => draftRequest(i)).pipe(
    Effect.map((drafts) => new Map(drafts.flatMap((d) => d.tools).map((t) => [t.name, t]))),
    Effect.mapError((e) => new AuthorError({ reason: e.reason }))
  )

/** Words of a parameter that is likely money: a hint for the author, never a rule. */
const MONEY = /amount|price|total|cost|fee|sum$/i

/** What is sound and still worth a second look. */
const advice = (pack: Pack, tools: ReadonlyMap<string, IntegrationTool>): readonly string[] => [
  ...[...tools.keys()].filter((name) => !pack.agents.some((a) => a.tools.includes(name))).map((name) =>
    `no agent uses ${name}: take its operation out, or name it in an agent's tools`
  ),
  ...[...tools.values()].flatMap((t) => {
    const money = t.parameters.find((p) => (p.type === "number" || p.type === "integer") && MONEY.test(p.name))
    return [
      ...(isWrite(t.method) && t.amountParam === undefined && money
        ? [
          `${t.name} changes something and takes ${money.name}: if that is money, say so with "amountParam", or no limit `
          + "holds for it and the approver is not shown it"
        ]
        : []),
      ...(t.description.includes(TODO) ? [`${t.name} still says ${TODO}: its description is what the model reads`] : [])
    ]
  }),
  ...pack.integrations.flatMap((i) =>
    /^https?:\/\/(localhost|127\.|\[::1\])/.test(i.baseUrl) &&
      !pack.settings.some((s) => s.kind === "address" && s.integration === i.id && s.required)
      ? [`${i.id} is at ${i.baseUrl}: give the pack a required setting of kind "address" for it`]
      : []
  ),
  ...pack.agents.flatMap((a) =>
    a.limits.maxTotalTokens === undefined
      ? [`${a.id} has no maxTotalTokens: only its steps limit what a run costs`]
      : []
  ),
  ...pack.jobs.flatMap((j) => {
    const agent = pack.agents.find((a) => a.id === j.agentId)
    return j.test === undefined && agent?.conversation !== true && Object.keys(j.input).length > 0
      ? [
        `job ${j.id} has no "test": say what its answer must hold, and a manager sees whether it does before admitting`
      ]
      : []
  })
]

const model = ({ model: m }: AgentSpec) => `${m.provider ?? ""} ${m.id}`.trim()

const toolLine = (name: string, tools: ReadonlyMap<string, IntegrationTool>, required: ReadonlyMap<string, string>) => {
  const tool = tools.get(name)
  if (!tool) return `    uses     ${name} (${required.get(name) ?? "required"})`
  return isWrite(tool.method)
    ? `    changes  ${name} (${tool.classification}): a person approves each call${
      tool.amountParam ? `, and sees ${tool.amountParam} as the amount` : ""
    }`
    : `    reads    ${name} (${tool.classification})`
}

const startsBy = (j: Pack["jobs"][number]) =>
  [
    j.manual ? "by hand" : undefined,
    j.schedule ? `on a schedule (${j.schedule.cron ?? `every ${j.schedule.every ?? ""}`})` : undefined,
    j.push ? `by a webhook (${j.push.eventType})` : undefined,
    j.a2a ? "by another agent" : undefined
  ].filter((x) => x !== undefined).join(", ") +
  (j.concurrentRuns === undefined ? "" : `; at most ${j.concurrentRuns} at work at once, the others wait their turn`)

/** What a sound pack does and needs, for the author to compare with what they meant. */
export const describePack = (pack: Pack) =>
  Effect.map(toolsOf(pack), (tools) => {
    const required = new Map([
      ...Object.entries(pack.requires.servers).flatMap(([id, names]) =>
        names.map((n) => [n, `of the catalog server ${id}, which the tenant must have`] as const)
      ),
      ...Object.entries(pack.requires.databases).flatMap(([id, names]) =>
        names.map((n) => [n, `of the data source ${id}, which the tenant must have`] as const)
      ),
      ...pack.requires.tools.map((n) => [n, "of an API the tenant must have"] as const)
    ])
    const secrets = [
      ...pack.integrations.flatMap((i) => i.subscription ? [`${i.subscription.secret}, the key of ${i.id}`] : []),
      ...pack.jobs.flatMap((j) => j.push ? [`${j.push.secret}, which signs the webhook of ${j.id}`] : [])
    ]
    const hints = advice(pack, tools)
    const list = (title: string, lines: readonly string[]) => lines.length === 0 ? [] : ["", title, ...lines]
    return [
      `${pack.id} ${pack.version} is sound: the platform would take it.`,
      ...list(
        "Agents",
        pack.agents.flatMap((a) => [
          `  ${a.id}: ${
            a.riskTier === "low_trust" ? "low trust" : "standard trust"
          }, at most ${a.limits.maxSteps} steps, ${model(a)}${a.conversation ? ", talks with a person" : ""}`,
          ...a.tools.map((t) => toolLine(t, tools, required)),
          ...(a.skills ?? []).map((s) => `    follows  the skill ${s}`),
          ...(a.team ? [`    leads    ${a.team.join(", ")}`] : []),
          ...(a.peers ? [`    asks     ${a.peers.join(", ")}, on another platform`] : []),
          ...(a.tools.length + (a.team?.length ?? 0) + (a.peers?.length ?? 0) === 0 ? ["    has no tools"] : [])
        ])
      ),
      ...list(
        "Jobs",
        pack.jobs.map((j) =>
          `  ${j.id}: ${j.agentId}, started ${startsBy(j)}${
            j.test ? `; its answer must hold ${Object.keys(j.test.expect).join(", ")}` : ""
          }`
        )
      ),
      ...list(
        "Whoever installs it is asked for",
        pack.settings.map((s) => `  ${s.label}${s.required ? " (required)" : ""}`)
      ),
      ...list("Secrets it names, whose values the tenant must have", secrets.map((s) => `  ${s}`)),
      ...list("Worth a second look", hints.map((x) => `  - ${x}`))
    ].join("\n")
  })

export const checkPack = (folder: string) => Effect.flatMap(readPack(folder), describePack)

/** A folder nothing is in yet, or a refusal: what an author wrote is never written over. */
export const free = (folder: string) =>
  Effect.gen(function*() {
    const inside = yield* Effect.promise(() => readdir(folder).catch(() => []))
    if (inside.length > 0 || (yield* Effect.promise(() => stat(folder).then((s) => !s.isDirectory(), () => false)))) {
      return yield* refuse(`${folder} is not empty: choose another folder`)
    }
  })

/** A name for people out of an id. */
export const titleOf = (id: string) => id.replaceAll("-", " ").replace(/^./, (c) => c.toUpperCase())

/** A new pack: a small one that is sound and really runs, to change into what is wanted. */
export const newPack = (folder: string) =>
  Effect.gen(function*() {
    const id = basename(folder)
    if (!Schema.is(Slug)(id)) {
      return yield* refuse(`"${id}" cannot be a pack's id: lower case letters, digits and dashes`)
    }
    yield* free(folder)
    yield* files(`cannot write ${folder}`, async () => {
      await mkdir(folder, { recursive: true })
      await cp(starter, folder, { recursive: true })
      for (const e of await readdir(folder, { recursive: true, withFileTypes: true })) {
        if (!e.isFile()) continue
        const path = join(e.parentPath, e.name)
        const text = await readFile(path, "utf8")
        await writeFile(path, text.replaceAll(STARTER_ID, id).replaceAll("Holiday desk", titleOf(id)))
        if (e.name.includes(STARTER_ID)) await rename(path, join(e.parentPath, e.name.replaceAll(STARTER_ID, id)))
      }
    })
    const pack = yield* readPack(folder)
    return [
      `Started ${id} in ${folder}: an agent that answers questions about public holidays from a public API.`,
      "It is sound and runs as it is, with no key. Change it into what you want, and check it after each change.",
      "",
      yield* describePack(pack)
    ].join("\n")
  })

/** The pack as the one file the console's Packs page takes. Only a sound one is written. */
export const zipPack = (folder: string, out = `${folder}.zip`) =>
  Effect.gen(function*() {
    // It writes over an older one, so never over anything but a zip.
    if (!out.endsWith(".zip")) return yield* refuse(`${out} does not end in .zip`)
    const pack = yield* readPack(folder)
    const size = yield* files(`cannot write ${out}`, async () => {
      const parts = (await readdir(folder, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile() && e.name !== ".DS_Store").map((e) => join(e.parentPath, e.name)).sort()
      const entries = await Promise.all(
        parts.map(async (p) => ZipEntry.create(p.slice(folder.length + 1), await readFile(p)))
      )
      const chunks: Buffer[] = []
      for await (const chunk of createZipArchive(entries)) chunks.push(Buffer.from(chunk))
      const file = Buffer.concat(chunks)
      if (file.length <= MAX_ZIP) await writeFile(out, file)
      return file.length
    })
    if (size > MAX_ZIP) {
      return yield* refuse(
        `${pack.id} is ${Math.ceil(size / 1024)} KB as a file, and the console takes 1024: leave out of its OpenAPI `
          + "documents what no agent uses (add-api does that)"
      )
    }
    return `Wrote ${out} (${pack.id} ${pack.version}). A tenant admin uploads it on the console's Packs page.`
  })
