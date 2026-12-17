import { Effect, Exit } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { loadSkill, loadSkills } from "../src/skills"
import { compileSpec, decodeSpec } from "../src/spec"

let root = ""
const write = async (id: string, content: string) => {
  await mkdir(join(root, id), { recursive: true })
  await writeFile(join(root, id, "SKILL.md"), content)
}
const skill = (name: string, body = "Do it so.") => `---\nname: ${name}\ndescription: How to do it\n---\n\n${body}\n`

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "skills-"))
})
afterAll(() => rm(root, { recursive: true, force: true }))

describe("a skill's file", () => {
  it("gives its id, description and text, and a file beside the folders is not a skill", async () => {
    await write("good", skill("good"))
    await writeFile(join(root, "README.md"), "Not a skill.")
    expect(await Effect.runPromise(loadSkills(root))).toEqual([
      { id: "good", description: "How to do it", text: "Do it so." }
    ])
  })

  it.each([
    ["no-front", "Just text."],
    ["other-name", skill("something-else")],
    ["no-description", "---\nname: no-description\n---\ntext\n"],
    ["empty", skill("empty", "")],
    ["too-big", skill("too-big", "x".repeat(17_000))]
  ])("is refused: %s", async (id, content) => {
    await write(id, content)
    expect(Exit.isFailure(await Effect.runPromiseExit(loadSkill(root, id)))).toBe(true)
  })
})

describe("an agent with skills", () => {
  const spec = {
    id: "a",
    name: "A",
    description: "",
    riskTier: "standard",
    instructions: "Answer.",
    tools: [],
    skills: ["good"],
    output: {},
    limits: { maxSteps: 2, approvalTimeoutMs: 1000 },
    model: { id: "m" }
  }

  it("is given read_skill over its own skills only, as a read", async () => {
    const { declaration } = await Effect.runPromise(Effect.flatMap(decodeSpec(spec), (s) => compileSpec(s, {})))
    expect(declaration.skills).toEqual(["good"])
    expect(declaration.tools).toMatchObject([
      { name: "read_skill", sideEffect: "read", parameters: { id: { enum: ["good"] } } }
    ])
  })

  it("cannot name read_skill itself, nor a skill twice", async () => {
    for (const wrong of [{ tools: ["read_skill"] }, { skills: ["good", "good"] }]) {
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(decodeSpec({ ...spec, ...wrong }), (s) => compileSpec(s, {}))
      )
      expect(Exit.isFailure(exit)).toBe(true)
    }
  })
})
