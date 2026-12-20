// The dependency advisor as the generic worker serves it, without Temporal: its spec file against the shipped
// MCP catalog entry (a server someone else hosts, never contacted here) and its skill, on a scripted model. The server
// itself is checked by the public test in packages/arc-mcp (MCP_PUBLIC=on), which never blocks a merge.
import { staticSecrets } from "@agent-platform/arc-config"
import { buildRequest, compileSpec, decodeSpec } from "@agent-platform/arc-llm"
import { loadSkills, skillsRoot } from "@agent-platform/arc-llm/skills"
import { catalogRoot, connectionFor, loadEntry, mcpCatalog } from "@agent-platform/arc-mcp"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import raw from "../../../specs/dependency-advisor.spec.json" with { type: "json" }

const scopes = new URL("../../../../config/scopes.json", import.meta.url)

const load = Effect.scoped(Effect.gen(function*() {
  const entry = yield* loadEntry(catalogRoot, "deepwiki")
  const connection = yield* connectionFor(entry, "acme", {})
  const catalog = yield* mcpCatalog({
    manifest: entry.manifest,
    connections: { acme: connection },
    secrets: staticSecrets({}),
    lazy: true // as the generic worker serves it: nothing connects before a call, so this test never reaches the network
  })
  const spec = yield* decodeSpec(raw)
  const all = yield* loadSkills(skillsRoot)
  const skills = (spec.skills ?? []).map((id) => all.find((s) => s.id === id)!)
  return { entry, spec, skills, ...(yield* compileSpec(spec, catalog)) }
}))

describe("the dependency advisor", () => {
  it("uses a hosted server at its reviewed address, with no key and nothing to install", async () => {
    const { entry } = await Effect.runPromise(load)
    if (entry.kind !== "hosted") throw new Error("a hosted entry")
    expect(entry.entry.hosted.url).toBe("https://mcp.deepwiki.com/mcp")
    expect(entry.entry.hosted.key).toBeUndefined()
  })

  it("only reads public things, and is offered two of the server's three read tools", async () => {
    const { declaration, entry } = await Effect.runPromise(load)
    expect(declaration.tools.every((t) => t.sideEffect === "read" && t.classification === "public")).toBe(true)
    expect(declaration.tools.map((t) => t.name).filter((n) => n.startsWith("deepwiki.")).sort()).toEqual([
      "deepwiki.ask",
      "deepwiki.topics"
    ])
    expect(entry.manifest.tools.map((t) => t.remoteName)).not.toContain("read_wiki_contents")
  })

  it("has a skill its tenant has", async () => {
    const { spec, skills } = await Effect.runPromise(load)
    expect(skills.every(Boolean)).toBe(true)
    const { tenants } = JSON.parse(await readFile(scopes, "utf8"))
    expect(tenants.acme.skills).toEqual(expect.arrayContaining([...spec.skills!]))
  })

  it("is given the company's rule only once it has read the skill", async () => {
    const { spec, skills, declaration } = await Effect.runPromise(load)
    const ask = (history: Parameters<typeof buildRequest>[0]["history"]) =>
      buildRequest({
        spec,
        skills,
        descriptors: declaration.tools.filter((t) => spec.tools.includes(t.name)),
        input: { repository: "colinhacks/zod" },
        step: history.length,
        history
      }).system
    expect(ask([])).not.toContain("copyleft")
    expect(ask([{ tool: "read_skill", args: { id: "dependency-review" }, result: { loaded: "dependency-review" } }]))
      .toContain("copyleft")
  })
})
