import { staticSecrets } from "@agent-platform/arc-config"
import { type Args, canonicalHash } from "@agent-platform/arc-runtime"
import { startClosedNetwork, startPlatformNetwork, startProbeImage, testCatalogRoot } from "@agent-platform/testing"
import { ConfigProvider, Effect, Exit, Schedule } from "effect"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  type Connection,
  containerName,
  dockerCli,
  inspectServer,
  install,
  type InstalledEntry,
  type InstalledLoadedEntry,
  loadInstalledEntry,
  type Manifest,
  mcpCatalog,
  type NetworkKind,
  unconfined,
  uninstall
} from "../src"

// What an installed server can and cannot do, seen from inside one: the real installer, the real Docker of this
// machine, an image pulled from a real registry, and a network with a real database and token issuer on it.

const docker = (...args: string[]) => Effect.runPromise(dockerCli({ step: "test", args }))
const failureOf = async <A, E>(effect: Effect.Effect<A, E>) => {
  const exit = await Effect.runPromiseExit(effect)
  return Exit.isFailure(exit) ? String(exit.cause) : "succeeded"
}

const CLIENT = "mcp-fake-kb-acme"
const issuerSettings = readFileSync(new URL("../../../deploy/compose/dex-mcp.yaml", import.meta.url), "utf8")
const [probe, closed, platform] = await Promise.all([
  startProbeImage(),
  startClosedNetwork(),
  startPlatformNetwork((issuer, port) =>
    issuerSettings
      .replace(/^issuer: .*$/m, `issuer: ${issuer}`)
      .replace("0.0.0.0:5557", `0.0.0.0:${port}`)
      .replace(/^staticClients:[\s\S]*/m, `staticClients: [{ id: ${CLIENT}, name: kb for acme, secret: s }]`)
  )
])
const suffix = randomBytes(3).toString("hex")
const networks = { closed: closed.name, open: `test-open-${suffix}`, platform: platform.name }
const installed: Array<{ id: string; tenant: string }> = []
afterAll(async () => {
  await Promise.all(installed.map(({ id, tenant }) => Effect.runPromise(uninstall(id, tenant))))
  await Promise.all([closed.stop(), platform.stop(), probe.stop(), docker("network", "rm", networks.open)])
}, 60_000)

const database = { container: platform.postgres.container, user: "platform" }
const secrets = staticSecrets({ "kb-reader": ["pw"], [CLIENT]: ["s"] })

const entryOf = (kind: NetworkKind | undefined, more: Partial<InstalledEntry> = {}): InstalledEntry => ({
  id: `probe-${kind ?? "unsaid"}-${suffix}`,
  title: "Probe",
  publisher: "test",
  description: "Says what it can do from inside.",
  license: "none",
  source: { kind: "manual" },
  version: "1.0.0",
  assessment: [],
  image: probe.image,
  port: 8000,
  args: [],
  env: {},
  secrets: {},
  ...(kind ? { network: kind } : {}),
  ...more
})

/** What the server says about its tools, asked once, of a container outside the installer. */
const digests = await (async () => {
  const name = `probe-asked-${suffix}`
  await docker("run", "-d", "--name", name, "--network", networks.closed, probe.image)
  try {
    const connection: Connection = { transport: "http", url: `${await closed.near(name, 8000)}/mcp` }
    const asked = inspectServer("probe", connection, secrets).pipe(
      Effect.retry({ times: 40, schedule: Schedule.spaced("250 millis") })
    )
    const { tools } = await Effect.runPromise(asked)
    return new Map(tools.map((t) => [t.name, t.inputSchemaDigest]))
  } finally {
    await docker("rm", "-f", name)
  }
})()

const manifestOf = (id: string): Manifest => {
  const tool = (
    remoteName: string,
    parameters: Manifest["tools"][number]["parameters"],
    fields: Record<string, { type: "string" | "number" | "boolean" }>
  ): Manifest["tools"][number] => ({
    name: `probe.${remoteName}`,
    remoteName,
    inputSchemaDigest: digests.get(remoteName)!,
    description: remoteName,
    sideEffect: "read",
    classification: "public",
    capability: "probe",
    parameters,
    // A name nobody answers for takes the resolver five seconds to give up on.
    timeoutSeconds: 20,
    result: { kind: "rows", key: "rows", fields }
  })
  return {
    server: { id, name: "probe", version: "1.0.0" },
    tools: [
      tool("reach", { host: { type: "string" }, port: { type: "number" } }, { reached: { type: "boolean" } }),
      tool("resolve", { host: { type: "string" } }, { known: { type: "boolean" } }),
      tool(
        "rights",
        {},
        {
          user: { type: "number" },
          capabilities: { type: "string" },
          bounding: { type: "string" },
          noNewPrivileges: { type: "boolean" },
          writesDisk: { type: "boolean" },
          writesTmp: { type: "boolean" }
        }
      ),
      tool("eat", { megabytes: { type: "number" } }, { eaten: { type: "number" } })
    ]
  }
}
const loadedOf = (entry: InstalledEntry): InstalledLoadedEntry => {
  const manifest = manifestOf(entry.id)
  const content = { entry, manifest, config: null, seed: null }
  return {
    kind: "installed",
    entry,
    manifest,
    config: undefined,
    seed: undefined,
    content,
    hash: canonicalHash(content)
  }
}

/** Installs a probe, and gives a way to call it as a worker does. */
const start = async (entry: InstalledEntry) => {
  const name = containerName(entry.id, "acme")
  const from = entry.network === "platform" ? platform : closed
  const url = `${await from.near(name, entry.port)}/mcp`
  installed.push({ id: entry.id, tenant: "acme" })
  const loaded = loadedOf(entry)
  await Effect.runPromise(install({ loaded, tenant: "acme", secrets, networks, database, url }))
  const call = (tool: string, args: Args = {}) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const connections = { acme: { transport: "http" as const, url } }
      const catalog = yield* mcpCatalog({ manifest: loaded.manifest, connections, secrets })
      const { rows } = yield* catalog[`probe.${tool}`]!.impl(args, { tenant: "acme", runId: "r", idempotencyKey: "k" })
      return (rows as Array<Record<string, unknown>>)[0]!
    })))
  /** Which of these it reaches, asked all at once. */
  const reaches = async (ways: ReadonlyArray<readonly [string, number]>) => {
    const answers = await Promise.all(ways.map(([host, port]) => call("reach", { host, port })))
    return ways.filter((_, i) => answers[i]!["reached"]).map(([host, port]) => `${host}:${port}`)
  }
  return { name, call, reaches }
}

type Server = Awaited<ReturnType<typeof start>>
let shut: Server
let open: Server
let inside: Server
// Here and not above, so that what did start is removed when something else did not.
beforeAll(async () => {
  const started = await Promise.allSettled(
    [undefined, "open" as const, "platform" as const].map((k) => start(entryOf(k)))
  )
  const failed = started.find((s) => s.status === "rejected")
  if (failed) throw failed.reason
  ;[shut, open, inside] = started.flatMap((s) => s.status === "fulfilled" ? [s.value] : []) as [Server, Server, Server]
}, 120_000)

describe("what an installed server reaches", () => {
  const { address, published } = platform.postgres
  /** Every way to the database there is: by name, by address, and as the machine publishes it. */
  const ways = async (): Promise<ReadonlyArray<readonly [string, number]>> => {
    const gateways = await Promise.all(
      ["bridge", platform.name].map((n) =>
        docker("network", "inspect", n, "--format", "{{(index .IPAM.Config 0).Gateway}}")
      )
    )
    const subnet = await docker("network", "inspect", closed.name, "--format", "{{(index .IPAM.Config 0).Subnet}}")
    const first = subnet.replace(/\d+\/\d+$/, "1")
    return [["postgres", 5432], [address, 5432], ...[...gateways, first].map((g) => [g, published] as const)]
  }

  it("is nothing for one whose entry says nothing: no database, no internet", async () => {
    expect(await shut.reaches([...await ways(), ["1.1.1.1", 443], ["example.com", 443]])).toEqual([])
    // Nor can it ask for a name outside, which would carry data out in the question.
    expect(await shut.call("resolve", { host: "example.com" })).toEqual({ known: false })
  }, 60_000)

  it("is the internet for an open one, and nothing of the platform's by name", async () => {
    // Not asked by address: Docker lets a container reach a port that the machine publishes, another network's too.
    // An open server may reach those (docs/mcp.md).
    const asked = [["1.1.1.1", 443], ["example.com", 443], ["postgres", 5432]] as const
    expect(await open.reaches(asked)).toEqual(["1.1.1.1:443", "example.com:443"])
    expect(await open.call("resolve", { host: "example.com" })).toEqual({ known: true })
  }, 60_000)

  it("is the database for one that says it needs the platform's network", async () => {
    expect(await inside.reaches([["postgres", 5432], [address, 5432]])).toEqual(["postgres:5432", `${address}:5432`])
  })
})

describe("what an installed server may do", () => {
  it("is what a plain user may, with nothing but /tmp to write to", async () => {
    for (const server of [shut, open, inside]) {
      expect(await server.call("rights")).toEqual({
        user: 65532,
        capabilities: "0000000000000000",
        bounding: "0000000000000000",
        noNewPrivileges: true,
        writesDisk: false,
        writesTmp: true
      })
    }
  })

  it("ends at its share of the memory: it is stopped and comes back, and the others do not notice", async () => {
    await expect(shut.call("eat", { megabytes: 600 })).rejects.toThrow()
    expect(await open.call("eat", { megabytes: 20 })).toEqual({ eaten: 20 })
    await expect.poll(() => shut.call("eat", { megabytes: 20 }).catch(() => undefined), { timeout: 20_000 })
      .toEqual({ eaten: 20 })
    expect(Number(await docker("inspect", shut.name, "--format", "{{.RestartCount}}"))).toBeGreaterThan(0)
    expect(await docker("inspect", open.name, "--format", "{{.RestartCount}}")).toBe("0")
  }, 40_000)

  it("grows with what its entry asks for", async () => {
    const limits = await docker("inspect", shut.name, "--format", "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}")
    expect(limits).toBe(`${256 * 1024 * 1024} 500000000`)
    const large = await start(entryOf("closed", { id: `probe-large-${suffix}`, limits: { memoryMb: 768, cpus: 1 } }))
    expect(await large.call("eat", { megabytes: 600 })).toEqual({ eaten: 600 })
  }, 40_000)
})

describe("a server that has just been started", () => {
  it("is waited for while it does not answer, longer than one takes on a machine at rest", async () => {
    const env = { START_AFTER_SECONDS: "12" }
    const slow = await start(entryOf("closed", { id: `probe-slow-${suffix}`, env }))
    expect(await slow.call("rights")).toMatchObject({ user: 65532 })
  }, 60_000)

  it("is not waited for when what it offers is not what was reviewed, and is taken away", async () => {
    const loaded = loadedOf(entryOf("closed", { id: `probe-other-${suffix}` }))
    const manifest = { ...loaded.manifest, server: { ...loaded.manifest.server, version: "2.0.0" } }
    const name = containerName(loaded.entry.id, "acme")
    const url = `${await closed.near(name, 8000)}/mcp`
    const refused = install({ loaded: { ...loaded, manifest }, tenant: "acme", secrets, networks, database, url })
    expect(await failureOf(refused)).toMatch(/server version differs from the manifest/)
    expect(await docker("ps", "-aq", "--filter", `name=^/${name}$`)).toBe("")
  }, 30_000)
})

describe("a network that is not what it is called", () => {
  const refusal = (over: Partial<typeof networks>, more: { publish?: number } = {}) => {
    const loaded = loadedOf(entryOf("closed", { id: `probe-refused-${suffix}` }))
    return failureOf(install({
      loaded,
      tenant: "acme",
      secrets,
      networks: { ...networks, ...over },
      database,
      ...more
    }))
  }
  const absent = () => docker("ps", "-aq", "--filter", `name=^/${containerName(`probe-refused-${suffix}`, "acme")}$`)

  it("is refused before anything is started: one with a way out, one with the machine on it, none at all", async () => {
    const internal = await startClosedNetwork(["--internal"])
    try {
      expect(await refusal({ closed: platform.name })).toMatch(/is not closed: it must be internal/)
      expect(await refusal({ closed: internal.name })).toMatch(/is not closed: it must be internal/)
      expect(await refusal({ closed: "no-such-network" })).toMatch(/there is no Docker network no-such-network/)
      expect(await absent()).toBe("")
    } finally {
      await internal.stop()
    }
  })

  it("does not publish a closed server on the machine", async () => {
    expect(await refusal({}, { publish: 18_999 })).toMatch(/a closed server cannot be published/)
    expect(await absent()).toBe("")
  })
})

describe("a server installed before there were limits", () => {
  it("is named, and one installed now is not", async () => {
    const name = `probe-old-${suffix}`
    await docker("create", "--name", name, "--label", "agent-platform.mcp=x", probe.image)
    try {
      const found = await Effect.runPromise(unconfined)
      expect(found).toContain(name)
      expect(found).not.toContain(shut.name)
    } finally {
      await docker("rm", "-f", name)
    }
  })
})

describe("a product with a configuration, a database and tokens", () => {
  it("is installed under the same limits, and answers only its own callers", async () => {
    const loaded = await Effect.runPromise(loadInstalledEntry(testCatalogRoot, "fake-kb"))
    const url = `${await platform.near(CLIENT, loaded.entry.port)}/mcp`
    const steps: string[] = []
    if (await docker("ps", "-aq", "--filter", `name=^/${CLIENT}$`)) {
      throw new Error(`a container named ${CLIENT} exists: remove it to run this suite`)
    }
    installed.push({ id: "fake-kb", tenant: "acme" })
    const done = await Effect.runPromise(
      install({
        loaded,
        tenant: "acme",
        secrets,
        networks,
        database,
        url,
        onStep: (s) => Effect.sync(() => steps.push(s))
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { MCP_OIDC_ISSUER: platform.issuer } })
        )
      )
    )
    expect(steps).toEqual([
      "database seeded",
      "image ready, by its pinned digest",
      "server started",
      "server matches the manifest"
    ])
    const search = (connection: Connection) =>
      Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const catalog = yield* mcpCatalog({ manifest: loaded.manifest, connections: { acme: connection }, secrets })
        return yield* catalog["kb.search"]!.impl(
          { query: "refund invoice" },
          { tenant: "acme", runId: "r", idempotencyKey: "k" }
        )
      })))
    expect(await search(done.connection)).toEqual({ articles: [{ articleId: "KB-1", title: "Billing FAQ" }] })
    await expect(search({ transport: "http", url })).rejects.toThrow()
  }, 60_000)
})
