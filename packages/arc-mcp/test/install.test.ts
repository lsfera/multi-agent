import { staticSecrets } from "@agent-platform/arc-config"
import { Effect, Exit, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { catalogRoot, type Command, EntrySchema, install, loadEntry, uninstall } from "../src"

const load = () => Effect.runPromise(loadEntry(catalogRoot, "postgres-kb"))
const failureOf = async <A, E>(effect: Effect.Effect<A, E>) => {
  const exit = await Effect.runPromiseExit(effect)
  return Exit.isFailure(exit) ? String(exit.cause) : "succeeded"
}

/** Records the docker commands; `ps` answers with what the test says is there. */
const fakeDocker = (ps = "") => {
  const commands: Command[] = []
  return {
    commands,
    docker: (c: Command) =>
      Effect.sync(() => {
        commands.push(c)
        return c.args[0] === "ps" ? ps : ""
      })
  }
}
const options = { tenant: "acme", network: "net", database: { container: "db", user: "platform" } }

describe("the shipped entry", () => {
  it("loads, pinned by digest", async () => {
    const { entry, hash } = await load()
    expect(entry.image).toMatch(/@sha256:[a-f0-9]{64}$/)
    expect(hash).toMatch(/^sha256:/)
  })

  it("refuses an image without a digest", async () => {
    const { entry } = await load()
    const decode = Schema.decodeUnknownExit(EntrySchema)
    expect(Exit.isFailure(decode({ ...entry, image: "example/server:latest" }))).toBe(true)
  })

  it("does not take a path as an id", async () => {
    expect(await failureOf(loadEntry(catalogRoot, "../policy"))).toMatch(/not a catalog entry id/)
  })
})

describe("install", () => {
  it("changes nothing when a secret is missing", async () => {
    const d = fakeDocker()
    const out = await failureOf(install({ ...options, loaded: await load(), secrets: staticSecrets({}), ...d }))
    expect(out).toMatch(/kb-reader is not configured/)
    expect(d.commands).toEqual([])
  })

  it("never touches a container it did not install", async () => {
    const d = fakeDocker("mcp-postgres-kb-acme|")
    const secrets = staticSecrets({ "kb-reader": ["pw"] })
    expect(await failureOf(install({ ...options, loaded: await load(), secrets, ...d }))).toMatch(/was not installed/)
    expect(await failureOf(uninstall("postgres-kb", "acme", d.docker))).toMatch(/was not installed/)
    expect(d.commands.every((c) => c.args[0] === "ps")).toBe(true)
  })
})
