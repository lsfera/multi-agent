import { type AgentSpec, AgentSpecSchema, specProblem } from "@agent-platform/arc-llm"
import { parseSkill } from "@agent-platform/arc-llm/skills"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Data, Effect, Option, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { agentLimits, jobLimits, skillProblem, startProblem, teamProblem } from "../domain/definition-rules"
import { Unavailable } from "../domain/errors"
import { draftRequest, IntegrationRequestSchema } from "../domain/integration-request"
import { JobSchema } from "../domain/jobs"
import { unkeepable } from "../domain/keepable"
import {
  defaultOf,
  type Pack,
  PACK_FORMAT,
  type PackContent,
  type PackJob,
  PackManifestSchema,
  type PackRequires,
  type PackSetting,
  settingTarget
} from "../domain/packs"

// The agent packs in git (packs/<id>/), read once at startup. Strictly: whatever a pack gets wrong for every tenant is
// found here, when it is reviewed and deployed, and not in a tenant's preview. One a tenant uploads as a file is held to
// the same (pack-file.ts).

/** What the API knows of the packs. Tests supply their own. */
export interface PackCatalog {
  list(): readonly Pack[]
}

export const noPacks: PackCatalog = { list: () => [] }

/** The repository's own packs. */
export const packsRoot = new URL("../../../../packs", import.meta.url).pathname

export class InvalidPack extends Data.TaggedError("InvalidPack")<{
  readonly pack: string
  readonly reason: string
  /** Each thing that is wrong, when several were found in one reading: `reason` is all of them in one line. */
  readonly problems?: readonly string[]
}> {
  override get message() {
    return `${this.pack}: ${this.reason}`
  }
}

const strict = { onExcessProperty: "error" } as const

/**
 * The version a manifest names, if it is one that is not read here. Nothing else about the pack can then be judged: what
 * is right in another version would look like a mistake in every file.
 */
const otherFormat = (manifest: unknown): string | undefined =>
  manifest !== null && typeof manifest === "object" && "format" in manifest && manifest.format !== PACK_FORMAT
    ? short(JSON.stringify(manifest.format))
    : undefined

/** What a pack's files may be called, and which part each is. */
const FILES = {
  manifest: /^(pack)\.json$/,
  document: /^integrations\/([^/]+)\.openapi\.json$/,
  integration: /^integrations\/([^/]+)\.json$/,
  agent: /^agents\/([^/]+)\.spec\.json$/,
  skill: /^skills\/([^/]+)\/SKILL\.md$/,
  job: /^jobs\/([^/]+)\.job\.json$/
}
type FileKind = keyof typeof FILES

/** Names given more than once. */
const repeated = (names: readonly string[]) => {
  const seen = new Set<string>(), again = new Set<string>()
  for (const n of names) (seen.has(n) ? again : seen).add(n)
  return [...again]
}

/** The most that is said of one pack: a file made to be wrong in every line must not make an answer of every line. */
const MAX_SAID = 50, MAX_LENGTH = 500
const short = (s: string) => s.length > MAX_LENGTH ? `${s.slice(0, MAX_LENGTH)}...` : s
const said = (problems: readonly string[]) => [
  ...problems.slice(0, MAX_SAID).map(short),
  ...(problems.length > MAX_SAID ? [`and ${problems.length - MAX_SAID} more`] : [])
]

/** What macOS adds to a folder that was looked at, and to every zip. It is not the author's: no part, and no mistake. */
export const addedByMacOs = (name: string) => name.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(name)

/** A tool as the rules look at it: what the pack brings is known, what it requires is only a name. */
interface KnownTool {
  readonly name: string
  readonly parameters: readonly string[]
  readonly restricted: boolean
}

const agentProblems = (
  { agents, skills, requires }: Pick<Pack, "agents" | "skills" | "requires">,
  own: readonly KnownTool[]
): readonly string[] => {
  const byId = new Map(agents.map((a) => [a.id, a]))
  const ownTools = new Map(own.map((t) => [t.name, t]))
  const ownSkills = new Set(skills.map((s) => s.id))
  const required = new Set(requiredTools(requires))
  const restricted = new Set(own.filter((t) => t.restricted).map((t) => t.name))
  const parametersOf = (name: string) => ownTools.get(name)?.parameters ?? []
  const about = (a: AgentSpec): readonly (string | undefined)[] => {
    const strangers = (a.team ?? []).filter((id) => !byId.has(id))
    return [
      agentLimits(a),
      ...a.tools.filter((t) => !required.has(t) && !ownTools.has(t)).map((t) =>
        `${a.id} uses ${t}, which the pack neither brings nor requires`
      ),
      ...(a.skills ?? []).filter((id) => !ownSkills.has(id)).map((id) => `${a.id}: ${id} is not a skill of the pack`),
      ...(a.peers ?? []).filter((id) => !requires.peers.includes(id)).map((id) =>
        `${a.id} asks ${id}: ${id} is not among the peers the pack requires`
      ),
      ...strangers.map((id) => `${a.id}: ${id} is not an agent of the pack`),
      specProblem(a, parametersOf),
      strangers.length === 0 ? teamProblem(a, byId, restricted) : undefined
    ]
  }
  return agents.flatMap(about).filter((p) => p !== undefined)
}

const requiredTools = (r: PackRequires) => [
  ...Object.values(r.servers).flat(),
  ...Object.values(r.databases).flat(),
  ...r.tools
]

/** What a pack requires is what its agents use and it does not bring: no more, and said once. */
const requirementProblems = ({ agents, requires }: Pick<Pack, "agents" | "requires">, own: readonly KnownTool[]) => {
  const tools = requiredTools(requires)
  const ownTools = new Set(own.map((t) => t.name))
  const used = new Set(agents.flatMap((a) => [...a.tools, ...(a.peers ?? [])]))
  return [
    ...repeated(tools).map((t) => `${t} is required twice`),
    ...tools.filter((t) => ownTools.has(t)).map((t) => `${t} is required and brought by the pack`),
    ...[...tools, ...requires.peers].filter((t) => !used.has(t)).map((t) => `${t} is required and no agent uses it`)
  ]
}

const jobProblems = ({ agents, jobs }: Pick<Pack, "agents" | "jobs">) =>
  jobs.flatMap((j) => {
    const agent = agents.find((a) => a.id === j.agentId)
    return [
      jobLimits(j),
      agent ? startProblem(j, agent.conversation === true) : `${j.agentId} is not an agent of the pack`
    ].filter((p) => p !== undefined).map((p) => `job ${j.id}: ${p}`)
  })

const settingProblems = (pack: PackContent) => {
  const place = (s: PackSetting) => [s.kind, settingTarget(s), s.kind === "input" ? s.field : ""].join(" ")
  return pack.settings.flatMap((s, i) => {
    const same = pack.settings.slice(0, i).find((x) => place(x) === place(s))
    return [
      same && same.id !== s.id ? `setting ${s.id} changes the same thing as ${same.id}` : undefined,
      defaultOf(pack, s) !== undefined
        ? undefined
        : s.kind !== "model"
        ? `setting ${s.id} has nothing to change`
        : s.required
        ? undefined
        : `setting ${s.id} has no single default, as the agents name several models: make it required`
    ].filter((p) => p !== undefined)
  }).concat(repeated(pack.settings.map((s) => s.id)).map((id) => `two settings are named ${id}`))
}

/** Everything wrong with how the parts of a pack fit together. */
const fitProblems = (pack: PackContent, own: readonly KnownTool[]): readonly string[] => [
  ...new Set([
    ...agentProblems(pack, own),
    ...requirementProblems(pack, own),
    ...jobProblems(pack),
    ...settingProblems(pack)
  ])
]

const knownTools = (drafts: ReadonlyArray<{ readonly tools: Drafted["tools"] }>) =>
  drafts.flatMap((i) => i.tools).map((t): KnownTool => ({
    name: t.name,
    parameters: t.parameters.map((p) => p.name),
    restricted: t.classification === "restricted"
  }))
type Drafted = Effect.Success<ReturnType<typeof draftRequest>>

/**
 * What is wrong with a pack that was kept, by the rules of today: one in git is read at every start, and one that was
 * uploaded only once, maybe by an earlier release with other rules.
 */
export const packProblems = Effect.fnUntraced(function*(pack: PackContent) {
  const [drafts, refused] = yield* Effect.partition(
    pack.integrations,
    (i) => Effect.mapError(draftRequest(i), (e) => `${i.id}: ${e.reason}`)
  )
  return said([
    ...refused,
    ...pack.skills.flatMap((s) => {
      const problem = skillProblem(s)
      return problem ? [`${s.id}: ${problem}`] : []
    }),
    // Without the tools of an API that is refused, all that uses them would look wrong too.
    ...(refused.length > 0 ? [] : fitProblems(pack, knownTools(drafts)))
  ])
})

/**
 * A pack from the text of its files, by path, wherever they were read: every check is here, so none depends on where a
 * pack comes from. What is wrong is said for every file at once, and then for how the parts fit together.
 */
export const parsePack = (id: string, texts: ReadonlyMap<string, string>) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new InvalidPack({ pack: id, reason })
    const allOf = (found: readonly string[]) => {
      const problems = said(found)
      return new InvalidPack({ pack: id, reason: problems.join("; "), problems })
    }
    const wrong: string[] = []
    /** Notes what is wrong with one file, so that the others are read too. */
    const noted = <A>(e: Effect.Effect<A, InvalidPack>): Effect.Effect<Option.Option<A>> =>
      Effect.catch(Effect.map(e, Option.some), ({ reason }) =>
        Effect.sync(() => {
          wrong.push(reason)
          return Option.none<A>()
        }))
    const eachNoted = <A>(
      all: ReadonlyArray<readonly [name: string, path: string]>,
      f: (file: readonly [name: string, path: string]) => Effect.Effect<A, InvalidPack>
    ) => Effect.map(Effect.forEach(all, (x) => noted(f(x))), (read) => read.flatMap(Option.toArray))

    const files = new Map<FileKind, Map<string, string>>()
    // Everything is a part or is refused: a file nobody reads would look as if it counted.
    for (const path of texts.keys()) {
      const kind = (Object.keys(FILES) as FileKind[]).find((k) => FILES[k].test(path))
      const name = kind && FILES[kind].exec(path)?.[1]
      if (!kind || name === undefined) wrong.push(`${path} is not part of a pack`)
      else files.set(kind, (files.get(kind) ?? new Map<string, string>()).set(name, path))
    }
    const names = (kind: FileKind) => [...(files.get(kind) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1))

    const textOf = (path: string): Effect.Effect<string, InvalidPack> => {
      const text = texts.get(path)
      if (text === undefined) return Effect.fail(bad(`${path} is missing`))
      const problem = unkeepable(text)
      return problem ? Effect.fail(bad(`${path} ${problem}`)) : Effect.succeed(text)
    }
    const read = (path: string) =>
      textOf(path).pipe(
        Effect.flatMap((text) =>
          Effect.try({
            try: () => JSON.parse(text) as unknown,
            catch: (e) => bad(`${path}: ${e instanceof Error ? e.message : String(e)}`)
          })
        ),
        Effect.flatMap((value) => {
          const problem = unkeepable(value)
          return problem ? Effect.fail(bad(`${path} ${problem}`)) : Effect.succeed(value)
        })
      )
    const decode = <S extends Schema.Decoder<unknown>>(schema: S, path: string, raw: unknown) =>
      Schema.decodeUnknownEffect(schema)(raw, strict).pipe(Effect.mapError((e) => bad(`${path}: ${e.message}`)))
    const named = <A extends { readonly id: string }>(part: A, name: string, path: string, of = "file") =>
      part.id === name ? Effect.succeed(part) : Effect.fail(bad(`${path}: the id differs from the ${of}'s name`))

    const about = yield* noted(read("pack.json"))
    const other = Option.isSome(about) ? otherFormat(about.value) : undefined
    if (other !== undefined) {
      return yield* Effect.fail(
        bad(`pack.json: the pack is written in format ${other}, and this platform reads "${PACK_FORMAT}"`)
      )
    }
    const manifest = Option.isNone(about) ? about : yield* decode(PackManifestSchema, "pack.json", about.value).pipe(
      Effect.flatMap((m) => named(m, id, "pack.json", "folder")),
      noted
    )

    for (const [name, path] of names("document")) {
      if (!files.get("integration")?.has(name)) {
        wrong.push(`${path} is not part of a pack: no integration is named so`)
      }
    }
    const integrations = yield* eachNoted(names("integration"), ([name, path]) =>
      Effect.gen(function*() {
        // The document has a file of its own: it is the API's, and not what is said about it.
        const document = yield* read(`integrations/${name}.openapi.json`)
        const raw = yield* read(path)
        if (raw !== null && typeof raw === "object" && "document" in raw) {
          return yield* Effect.fail(bad(`${path}: the document goes in ${name}.openapi.json`))
        }
        const request = yield* decode(IntegrationRequestSchema, path, { ...(raw as object), document })
        yield* named(request, name, path)
        const draft = yield* Effect.mapError(draftRequest(request), (e) => bad(`${path}: ${e.reason}`))
        return { request, tools: draft.tools }
      }))

    const agents = yield* eachNoted(names("agent"), ([name, path]) =>
      read(path).pipe(
        Effect.flatMap((raw) => decode(AgentSpecSchema, path, raw)),
        Effect.flatMap((a) => named(a, name, path))
      ))
    if (names("agent").length === 0) wrong.push("a pack has at least one agent")

    const skills = yield* eachNoted(names("skill"), ([name, path]) =>
      Effect.gen(function*() {
        const skill = yield* Effect.mapError(
          parseSkill(name, yield* textOf(path)),
          (e) => bad(`${path}: ${e.reason}`)
        )
        const problem = skillProblem(skill)
        return problem ? yield* Effect.fail(bad(`${path}: ${problem}`)) : skill
      }))

    const jobs = yield* eachNoted(names("job"), ([name, path]) =>
      Effect.gen(function*() {
        const raw = yield* read(path)
        if (raw !== null && typeof raw === "object" && ("tenant" in raw || "team" in raw)) {
          return yield* Effect.fail(bad(`${path}: a job of a pack names no tenant or team`))
        }
        // Read as any job is, for a tenant that is not known yet.
        const { tenant: _, ...job } = yield* decode(JobSchema, path, { ...(raw as object), tenant: "-" })
        return yield* named(job satisfies PackJob, name, path)
      }))

    if (wrong.length > 0 || Option.isNone(manifest)) return yield* Effect.fail(allOf(wrong))
    // How the files are written is not what they say: the same parts in a later format are the same pack.
    const { format: _, requires, settings, ...rest } = manifest.value
    const content: PackContent = {
      ...rest,
      settings: settings ?? [],
      requires: {
        servers: requires?.servers ?? {},
        databases: requires?.databases ?? {},
        peers: requires?.peers ?? [],
        tools: requires?.tools ?? []
      },
      integrations: integrations.map((i) => i.request),
      skills,
      agents,
      jobs
    }
    // All of them, so that one reading is enough to put a pack right.
    const problems = fitProblems(content, knownTools(integrations))
    if (problems.length > 0) return yield* Effect.fail(allOf(problems))
    return { ...content, hash: canonicalHash(content) } satisfies Pack
  })

/** The text of every file of one pack's folder, by its path in it. */
const readFolder = (root: string, id: string) =>
  Effect.tryPromise({
    try: async () => {
      const folder = join(root, id)
      const entries = await readdir(folder, { recursive: true, withFileTypes: true })
      const texts = new Map<string, string>()
      for (const e of entries.filter((x) => !x.isDirectory())) {
        const path = relative(folder, join(e.parentPath, e.name))
        if (addedByMacOs(path)) continue
        // A link could lead out of what was reviewed.
        if (!e.isFile()) throw new Error(`${path} is not a plain file`)
        texts.set(path, await readFile(join(folder, path), "utf8"))
      }
      return texts
    },
    catch: (e) => new InvalidPack({ pack: id, reason: e instanceof Error ? e.message : String(e) })
  })

/** One pack from its folder: what the API reads at startup, and what an author checks before it gets there. */
export const packFromFolder = (root: string, id: string) =>
  Effect.flatMap(readFolder(root, id), (texts) => parsePack(id, texts))

/** Reads the folder once, at startup: a bad pack stops the API, as a bad skill does. A file beside the packs is not one. */
export const loadPackCatalog = (root: string) =>
  Effect.gen(function*() {
    const ids = yield* Effect.tryPromise({
      try: async () =>
        (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(),
      catch: () => new InvalidPack({ pack: root, reason: "cannot read the folder of packs (PACKS_DIR)" })
    })
    const packs = yield* Effect.forEach(ids, (id) => packFromFolder(root, id))
    return { list: () => packs } satisfies PackCatalog
  }).pipe(Effect.mapError((e) => new Unavailable({ cause: e.message })))
