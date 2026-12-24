import { staticSecrets } from "@agent-platform/arc-config"
import { testCatalogRoot } from "@agent-platform/testing"
import { ConfigProvider, Effect, Exit, Schema } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  catalogRoot,
  dockerCli,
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

/** The real Docker of this machine, like the rest of the suite's real services: what a failed install leaves is looked at there. */
const docker = (args: string[]) => Effect.runPromise(dockerCli({ step: "test", args }))
const name = "mcp-fake-kb-acme"
const exists = async () => (await docker(["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"])) !== ""
const gone = () => docker(["rm", "-f", name]).catch(() => "")
// None of these networks exists: nothing here may get as far as asking for one.
const options = {
  tenant: "acme",
  networks: { closed: "no-closed", open: "no-open", platform: "no-platform" },
  database: { container: "db", user: "platform" }
}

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
  // A container of this name that is not ours is somebody's installation: the suite stops and leaves it alone. What the
  // suite makes, it removes itself.
  beforeAll(async () => {
    if (await exists()) throw new Error(`a container named ${name} exists: remove it to run this suite`)
  })
  afterAll(gone)

  const client = { "mcp-fake-kb-acme": ["s"] }

  it("changes nothing when a secret is missing", async () => {
    const secrets = staticSecrets(client)
    const out = await failureOf(install({ ...options, loaded: await load(), secrets }).pipe(deployed))
    expect(out).toMatch(/kb-reader is not configured/)
    expect(await exists()).toBe(false)
  })

  it("changes nothing without a client secret for the server's tokens", async () => {
    const secrets = staticSecrets({ "kb-reader": ["pw"] })
    const out = await failureOf(install({ ...options, loaded: await load(), secrets }).pipe(deployed))
    expect(out).toMatch(/mcp-fake-kb-acme is not configured/)
    expect(await exists()).toBe(false)
  })

  it("changes nothing without an issuer", async () => {
    const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
    const out = await failureOf(install({ ...options, loaded: await load(), secrets }).pipe(configured({})))
    expect(out).toMatch(/MCP_OIDC_ISSUER is not set/)
    expect(await exists()).toBe(false)
  })

  it("changes nothing when the issuer gives no token, and says so", async () => {
    const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
    const out = await failureOf(
      install({ ...options, loaded: await load(), secrets }).pipe(
        configured({ MCP_OIDC_ISSUER: "http://127.0.0.1:1/dex" })
      )
    )
    expect(out).toMatch(/no token for mcp-fake-kb-acme from http:\/\/127.0.0.1:1\/dex/)
    expect(await exists()).toBe(false)
  })

  it("never touches a container it did not install", async () => {
    // A container of the same name with no label of the catalog: made here from nothing, so no network is needed.
    const dir = await mkdtemp(join(tmpdir(), "install-test-"))
    const image = "arc-mcp-install-test"
    try {
      await writeFile(join(dir, "marker"), "x")
      await writeFile(join(dir, "Dockerfile"), "FROM scratch\nCOPY marker /marker\n")
      await docker(["build", "-q", "-t", image, dir])
      await docker(["create", "--name", name, image, "/marker"])
      const secrets = staticSecrets({ ...client, "kb-reader": ["pw"] })
      expect(await failureOf(install({ ...options, loaded: await load(), secrets }).pipe(deployed))).toMatch(
        /was not installed/
      )
      expect(await failureOf(uninstall("fake-kb", "acme"))).toMatch(/was not installed/)
      expect(await exists()).toBe(true) // still there
    } finally {
      await gone()
      await docker(["rmi", "-f", image]).catch(() => "")
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
