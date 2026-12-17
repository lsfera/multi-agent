// The two support agents as the generic worker serves them, without Temporal or a database: their spec files against the
// shipped source and skills, on a scripted model.
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalog, dbCatalogRoot, loadSource } from "@agent-platform/arc-db"
import { buildRequest, compileSpec, decodeSpec } from "@agent-platform/arc-llm"
import { loadSkills, skillsRoot } from "@agent-platform/arc-llm/skills"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import advisor from "../../../specs/support-advisor.spec.json" with { type: "json" }
import writer from "../../../specs/support-reply.spec.json" with { type: "json" }

const scopes = new URL("../../../../config/scopes.json", import.meta.url)

const load = (raw: unknown) =>
  Effect.gen(function*() {
    const source = yield* loadSource(dbCatalogRoot, "shop")
    const catalog = dbCatalog({ source, secrets: staticSecrets({}), loginFor: () => Effect.succeed(undefined) })
    const spec = yield* decodeSpec(raw)
    const all = yield* loadSkills(skillsRoot)
    const skills = (spec.skills ?? []).map((id) => all.find((s) => s.id === id)!)
    return { spec, skills, ...(yield* compileSpec(spec, catalog)) }
  })

describe.each([["advisor", advisor], ["reply writer", writer]])("the support %s", (_, raw) => {
  it("only reads, and has skills its tenant has", async () => {
    const { declaration, spec, skills } = await Effect.runPromise(load(raw))
    expect(declaration.tools.every((t) => t.sideEffect === "read")).toBe(true)
    expect(skills.every(Boolean)).toBe(true)
    const { tenants } = JSON.parse(await readFile(scopes, "utf8"))
    expect(tenants.acme.skills).toEqual(expect.arrayContaining([...spec.skills!]))
  })

  it("is given a rule only once it has read its skill", async () => {
    const { spec, skills, declaration } = await Effect.runPromise(load(raw))
    const ask = (history: Parameters<typeof buildRequest>[0]["history"]) =>
      buildRequest({
        spec,
        skills,
        descriptors: declaration.tools.filter((t) => spec.tools.includes(t.name)),
        input: { question: "?" },
        step: history.length,
        history
      }).system
    const before = ask([])
    expect(before).toContain("- licence-seats: Adding users")
    expect(before).not.toContain("packs of 5")
    const after = ask([{ tool: "read_skill", args: { id: "licence-seats" }, result: { loaded: "licence-seats" } }])
    expect(after).toContain("packs of 5")
    // The others stay out.
    expect(after).not.toContain("retry the card once")
  })
})
