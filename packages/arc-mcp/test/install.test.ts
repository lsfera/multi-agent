import { staticSecrets } from "@agent-platform/arc-config"
import { testCatalogRoot } from "@agent-platform/testing"
import { ConfigProvider, Effect, Exit, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  catalogRoot,
  type Command,
  entryIds,
  install,
  InstalledEntrySchema,
  loadEntry,
  loadInstalledEntry,
  uninstall
} from "../src"

const load = () => Effect.runPromise(loadInstalledEntry(testCatalogRoot, "fake-kb"))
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

describe("a catalog entry", () => {
  it("loads, pinned by digest", async () => {
    const { entry, hash } = await load()
    expect(entry.image).toMatch(/@sha256:[a-f0-9]{64}$/)
    expect(hash).toMatch(/^sha256:/)
  })

  it("refuses an image without a digest", async () => {
    const { entry } = await load()
    const decode = Schema.decodeUnknownExit(InstalledEntrySchema)
    expect(Exit.isFailure(decode({ ...entry, image: "example/server:latest" }))).toBe(true)
  })

  it("does not take a path as an id", async () => {
    expect(await failureOf(loadEntry(testCatalogRoot, "../policy"))).toMatch(/not a catalog entry id/)
  })

  it("is a folder: a README beside the entries is not one", async () => {
    expect(await Effect.runPromise(entryIds(testCatalogRoot))).toEqual(["fake-kb"])
    expect(await Effect.runPromise(entryIds(catalogRoot))).not.toContain("README.md")
  })
})

/** The deployment's settings, given to a program instead of the process environment. */
const configured = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
const deployed = configured({ MCP_OIDC_ISSUER: "http://issuer.test/dex" })

describe("install", () => {
  const client = { "mcp-fake-kb-acme": ["s"] }

  it("changes nothing when a secret is missing", async () => {
    const d = fakeDocker()
    const secrets = staticSecrets(client)
    const out = await failureOf(install({ ...options, loaded: await load(), secrets, ...d }).pipe(deployed))
    expect(out).toMatch(/kb-reader is not configured/)
    expect(d.commands).toEqual([])
  })

  it("changes nothing without a client secret for the server's tokens", async () => {
    const d = fakeDocker()
    const secrets = staticSecrets({ "kb-reader": ["pw"] })
    const out = await failureOf(install({ ...options, loaded: await load(), secrets, ...d }).pipe(deployed))
    expect(out).toMatch(/mcp-fake-kb-acme is not configured/)
    expect(d.commands).toEqual([])
  })

  it("changes nothing without an issuer", async () => {
    const d = fakeDocker()
    const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
    const out = await failureOf(install({ ...options, loaded: await load(), secrets, ...d }).pipe(configured({})))
    expect(out).toMatch(/MCP_OIDC_ISSUER is not set/)
    expect(d.commands).toEqual([])
  })

  it("changes nothing when the issuer gives no token, and says so", async () => {
    const d = fakeDocker()
    const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
    const out = await failureOf(
      install({ ...options, loaded: await load(), secrets, ...d }).pipe(
        configured({ MCP_OIDC_ISSUER: "http://127.0.0.1:1/dex" })
      )
    )
    expect(out).toMatch(/no token for mcp-fake-kb-acme from http:\/\/127.0.0.1:1\/dex/)
    expect(d.commands.every((c) => c.args[0] === "ps")).toBe(true)
  })

  it("never touches a container it did not install", async () => {
    const d = fakeDocker("mcp-fake-kb-acme|")
    const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
    expect(await failureOf(install({ ...options, loaded: await load(), secrets, ...d }).pipe(deployed))).toMatch(
      /was not installed/
    )
    expect(await failureOf(uninstall("fake-kb", "acme", d.docker))).toMatch(/was not installed/)
    expect(d.commands.every((c) => c.args[0] === "ps")).toBe(true)
  })
})
