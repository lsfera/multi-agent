import { Data, Effect, Schema } from "effect"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "yaml"
import { type Skill, SkillSchema } from "./spec"

// A skill is a folder in skills/ with a SKILL.md: front matter (`name`, `description`) and the text a model is given
// once it reads it. Only that file is used: agents run no code. Its text is followed as instructions, so reviewing it
// is the sign-off. Kept apart from the package's index, so what only builds prompts (the box) reads no files.

/** The repository's skills for any tenant that is listed for them. */
export const skillsRoot = new URL("../../../skills", import.meta.url).pathname

const MAX_SKILL_BYTES = 16 * 1024
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/

export class InvalidSkill extends Data.TaggedError("InvalidSkill")<{
  readonly skill: string
  readonly reason: string
}> {
  override get message() {
    return `${this.skill}: ${this.reason}`
  }
}

const FrontMatter = Schema.Struct({ name: Schema.String, description: Schema.NonEmptyString })
const DOCUMENT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/

/** A skill from the text of its SKILL.md, wherever that was read. `id` is the name of its folder. */
export const parseSkill = (id: string, raw: string) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new InvalidSkill({ skill: id, reason })
    if (!ID.test(id)) return yield* Effect.fail(bad("not a skill id (lower case letters, digits and dashes)"))
    if (Buffer.byteLength(raw) > MAX_SKILL_BYTES) return yield* Effect.fail(bad("SKILL.md is larger than 16 KB"))
    const [, head, body] = DOCUMENT.exec(raw) ?? []
    if (head === undefined || body === undefined) {
      return yield* Effect.fail(bad("SKILL.md starts with front matter between two --- lines"))
    }
    const parsed = yield* Effect.try({ try: () => parse(head) as unknown, catch: () => bad("bad front matter") })
    const front = yield* Schema.decodeUnknownEffect(FrontMatter)(parsed).pipe(Effect.mapError((e) => bad(e.message)))
    if (front.name !== id) return yield* Effect.fail(bad("name differs from the folder name"))
    return yield* Schema.decodeUnknownEffect(SkillSchema)({
      id,
      description: front.description,
      text: body.trim()
    }).pipe(Effect.mapError((e) => bad(e.message)))
  })

export const loadSkill = (root: string, id: string) =>
  Effect.gen(function*() {
    // Before the id becomes part of a path.
    if (!ID.test(id)) return yield* parseSkill(id, "")
    const raw = yield* Effect.tryPromise({
      try: () => readFile(join(root, id, "SKILL.md"), "utf8"),
      catch: () => new InvalidSkill({ skill: id, reason: "cannot read SKILL.md" })
    })
    return yield* parseSkill(id, raw)
  })

/** Every skill under a root: its folders. A file beside them, such as a README, is not one. */
export const loadSkills = (root: string) =>
  Effect.gen(function*() {
    const ids = yield* Effect.tryPromise({
      try: async () =>
        (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(),
      catch: () => new InvalidSkill({ skill: root, reason: "cannot read the folder of skills (SKILLS_DIR)" })
    })
    return yield* Effect.forEach(ids, (id): Effect.Effect<Skill, InvalidSkill> => loadSkill(root, id))
  })

/**
 * A tenant's own skills, in `<tenants>/<tenant>/skills`: none when it has no such folder. One may not have the id of a
 * common skill: which of the two an agent follows would depend on what the tenant is listed for.
 */
export const loadTenantSkills = (tenants: string, tenant: string, common: readonly Skill[]) =>
  Effect.gen(function*() {
    const root = join(tenants, tenant, "skills")
    const there = yield* Effect.tryPromise({
      try: async () => {
        await readdir(tenants) // one that was pointed at and is not there is a mistake
        return await stat(root).then(() => true, (e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return false
          throw e
        })
      },
      catch: () => new InvalidSkill({ skill: root, reason: "cannot read the folders of tenants (TENANTS_DIR)" })
    })
    if (!there) return []
    const own = yield* loadSkills(root)
    const taken = own.find((s) => common.some((c) => c.id === s.id))
    if (taken) {
      return yield* Effect.fail(
        new InvalidSkill({ skill: `${tenant}/${taken.id}`, reason: "a common skill has this id" })
      )
    }
    return own
  })
