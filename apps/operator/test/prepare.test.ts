// The folder of an installation with its own Postgres and Temporal, made from its scopes.json alone, with this machine's openssl.
import { newKey } from "@agent-platform/temporal-access"
import { Effect } from "effect"
import { X509Certificate } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect, createServer } from "node:tls"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { prepare } from "../src/prepare"

const DAY = 86_400_000
let folder = ""
const at = (path: string) => join(folder, path)
const read = (path: string) => readFile(at(path), "utf8")
const scopes = (...tenants: string[]) =>
  writeFile(at("platform/scopes.json"), JSON.stringify({ tenants: Object.fromEntries(tenants.map((t) => [t, {}])) }))
const run = () => Effect.runPromise(prepare(folder))
const runAfter = async (days: number) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + days * DAY })
  await run().finally(() => vi.useRealTimers())
}
const refusal = () => Effect.runPromise(Effect.flip(prepare(folder))).then((e) => e.message)
/** Every file with its text. */
const files = async () => {
  const found = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
  const paths = found.map((f) => join(f.parentPath, f.name).slice(folder.length + 1)).sort()
  return Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await read(p)] as const)))
}
const changed = (before: Record<string, string>, after: Record<string, string>) =>
  Object.keys(after).filter((p) => before[p] !== after[p])
const claims = async (path: string) =>
  JSON.parse(Buffer.from((await read(path)).split(".")[1]!, "base64url").toString()) as { permissions: string[] }
const setting = async (path: string, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(await read(path))?.[1]

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "operator-"))
  await mkdir(at("platform"))
  await scopes("acme", "globex")
})
afterEach(() => rm(folder, { recursive: true, force: true }))

describe("the first time", () => {
  it("makes all that the containers need, for the operator's eyes only", async () => {
    expect(await run()).toMatch(/^the credentials for Temporal end on \d{4}-\d\d-\d\d:/)
    const made = Object.keys(await files()).filter((p) => !/^keys\/[\w-]{16}\.pem$/.test(p))
    expect(made).toEqual([
      ...["jwks.json", "platform-password", "postgres-password", "server.key", "server.pem", "temporal-password"]
        .map((f) => `base/${f}`),
      ...["authority.key", "authority.pem", "jwks.json"].map((f) => `keys/${f}`),
      ...["generated.env", "scopes.json", "secrets/temporal", "temporal-ca.pem"].map((f) => `platform/${f}`),
      ...["acme", "globex"].flatMap((t) =>
        ["generated.env", "secrets/installer", "secrets/temporal", "temporal-ca.pem"].map((f) => `tenants/${t}/${f}`)
      )
    ])
    for (
      const secret of ["base/server.key", "base/platform-password", "keys/authority.key", "platform/generated.env"]
    ) {
      expect(((await stat(at(secret))).mode & 0o077).toString(8), secret).toBe("0")
    }
  })

  it("gives each worker its own tenant only, and the API all of them", async () => {
    await run()
    expect((await claims("tenants/acme/secrets/temporal")).permissions).toEqual(["agents-acme:write"])
    expect((await claims("platform/secrets/temporal")).permissions).toEqual([
      "agents-acme:write",
      "agents-globex:write"
    ])
    const [acme, globex] = [
      await setting("tenants/acme/generated.env", "INGEST_TOKEN"),
      await setting("tenants/globex/generated.env", "INGEST_TOKEN")
    ]
    expect(acme).not.toBe(globex)
    expect(await setting("platform/generated.env", "INGEST_TOKENS")).toBe(`acme=${acme},globex=${globex}`)
    const installers = [await read("tenants/acme/secrets/installer"), await read("tenants/globex/secrets/installer")]
    expect(await setting("platform/generated.env", "INSTALLER_TOKENS")).toBe(
      `acme=${installers[0]},globex=${installers[1]}`
    )
    expect(new Set([acme, globex, ...installers]).size).toBe(4)
    // The private keys stay in keys/, which no machine gets.
    const elsewhere = Object.entries(await files()).filter(([p]) => !p.startsWith("keys/") && p !== "base/server.key")
    expect(elsewhere.filter(([, text]) => text.includes("PRIVATE KEY"))).toEqual([])
  })

  it("makes a certificate that shows a server named temporal to whoever trusts the authority", async () => {
    await run()
    const server = createServer({ cert: await read("base/server.pem"), key: await read("base/server.key") })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const { port } = server.address() as { port: number }
    const ask = async (servername: string) => {
      const ca = await read("platform/temporal-ca.pem")
      return new Promise<string>((resolve) => {
        const socket = connect({ port, host: "127.0.0.1", ca, servername }, () => (socket.end(), resolve("ok")))
        socket.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message))
      })
    }
    expect([await ask("temporal"), await ask("postgres")]).toEqual(["ok", "ERR_TLS_CERT_ALTNAME_INVALID"])
    server.close()
  })
})

describe("again", () => {
  it("changes nothing", async () => {
    await run()
    const before = await files()
    await run()
    expect(await files()).toEqual(before)
  })

  it("adds a tenant: the API's credential and settings change, the other tenants' files do not", async () => {
    await run()
    const before = await files()
    await scopes("acme", "globex", "initech")
    await run()
    expect(changed(before, await files())).toEqual([
      ...["generated.env", "scopes.json", "secrets/temporal"].map((f) => `platform/${f}`),
      ...["generated.env", "secrets/installer", "secrets/temporal", "temporal-ca.pem"].map((f) =>
        `tenants/initech/${f}`
      )
    ])
  })

  it("makes a tenant's credentials at the API again when its generated.env was deleted", async () => {
    await run()
    const before = await files()
    await rm(at("tenants/acme/generated.env"))
    await run()
    expect(changed(before, await files()))
      .toEqual(["platform/generated.env", "tenants/acme/generated.env", "tenants/acme/secrets/installer"])
  })

  it("renews credentials when two months of them are gone, and nothing else", async () => {
    await run()
    const before = await files()
    await runAfter(60)
    expect(await files()).toEqual(before)
    await runAfter(70)
    expect(changed(before, await files())).toEqual(
      ["platform", "tenants/acme", "tenants/globex"].map((p) => `${p}/secrets/temporal`)
    )
  })

  it("signs everything again with a new key", async () => {
    await run()
    const before = await files()
    const kid = await Effect.runPromise(newKey(at("keys")))
    await run()
    expect(changed(before, await files()).sort()).toEqual([
      ...["base/jwks.json", `keys/${kid}.pem`, "keys/jwks.json"],
      ...["platform", "tenants/acme", "tenants/globex"].map((p) => `${p}/secrets/temporal`)
    ].sort())
  })

  it("makes certificates again in their last year, and one that does not fit its key or its authority", async () => {
    await run()
    const before = await files()
    await writeFile(at("base/server.pem"), before["keys/authority.pem"]!)
    await run()
    const server = ["base/server.key", "base/server.pem"]
    expect(changed(before, await files())).toEqual(server)
    const authority = ["keys/authority.key", "keys/authority.pem"]
    const known = ["platform", "tenants/acme", "tenants/globex"].map((p) => `${p}/temporal-ca.pem`)
    const second = await files()
    await rm(at("keys/authority.key"))
    await run()
    expect(changed(second, await files())).toEqual([...server, ...authority, ...known])
    const third = await files()
    await runAfter(3300)
    expect(changed(third, await files())).toEqual(expect.arrayContaining([...server, ...authority, ...known]))
  })
})

describe("several control hosts", () => {
  const hosts = ["10.0.0.11", "10.0.0.12", "10.0.0.13"]
  const several = (...of: string[]) => Effect.runPromise(prepare(folder, { hosts: of, shared: "10.0.0.10" }))
  const own = ["base/copies-password", ...["key", "pem"].map((e) => `base/node.${e}`), "base/nodes.pem"]

  it("get a certificate of their own to know each other by, and the API what it knows Postgres by", async () => {
    await run()
    const one = Object.keys(await files())
    await several(...hosts)
    const all = await files()
    expect(Object.keys(all).filter((p) => !one.includes(p)))
      .toEqual([...own, "keys/nodes.key", "keys/nodes.pem", "platform/postgres-ca.pem"])
    const node = new X509Certificate(all["base/node.pem"]!)
    for (const h of [...hosts, "127.0.0.1"]) expect(node.checkIP(h), h).toBe(h)
    expect(node.checkHost("postgres")).toBe("postgres")
    // Another authority than Temporal's, which every worker's folder has: a certificate signed by that one is not theirs.
    const authority = new X509Certificate(all["keys/nodes.pem"]!)
    expect(node.verify(authority.publicKey)).toBe(true)
    expect(new X509Certificate(all["base/server.pem"]!).verify(authority.publicKey)).toBe(false)
    expect(all["platform/postgres-ca.pem"]).toBe(all["base/nodes.pem"])
    expect(Object.keys(all).filter((p) => p.startsWith("tenants/") && /node|postgres/.test(all[p]!))).toEqual([])
  })

  it("the API asks for Postgres's certificate, and workers find all at the shared address", async () => {
    await several(...hosts)
    expect(await setting("platform/generated.env", "DATABASE_URL"))
      .toMatch(/@postgres:5432\/platform\?sslmode=verify-full&sslrootcert=\/settings\/postgres-ca\.pem$/)
    expect(await setting("tenants/acme/generated.env", "CONTROL_API_URL")).toBe("http://10.0.0.10:8081")
    expect(await setting("tenants/acme/generated.env", "TEMPORAL_ADDRESS")).toBe("temporal:7233")
  })

  it("change nothing when they are the same, and only their certificate for another host", async () => {
    await several(...hosts)
    const before = await files()
    await several(...hosts)
    expect(await files()).toEqual(before)
    await several("10.0.0.11", "10.0.0.14", "10.0.0.13")
    expect(changed(before, await files())).toEqual(["base/node.key", "base/node.pem"])
  })

  it("do not get another authority by themselves: those that have the old one could not talk to them", async () => {
    await several(...hosts)
    const before = await files()
    await rm(at("keys/nodes.key"))
    await expect(several(...hosts)).rejects.toThrow(/keys\/nodes\.pem has less than a year left, or its key/)
    expect(await files()).toEqual(Object.fromEntries(Object.entries(before).filter(([p]) => p !== "keys/nodes.key")))
  })
})

describe("what it refuses, before it makes anything", () => {
  const untouched = async (reason: RegExp) => {
    const before = await files()
    expect(await refusal()).toMatch(reason)
    expect(await files()).toEqual(before)
  }
  it("a folder without scopes.json, or without a tenant in it", async () => {
    await scopes()
    await untouched(/names no tenant/)
    await writeFile(at("platform/scopes.json"), "{}")
    await untouched(/has no "tenants"/)
    await rm(at("platform/scopes.json"))
    await untouched(/no platform\/scopes.json/)
  })
  it("a tenant whose name can be no namespace", async () => {
    await scopes("Acme Inc")
    await untouched(/tenant "Acme Inc" cannot be part of a namespace/)
  })
  it("a folder of a tenant that scopes.json does not have", async () => {
    await mkdir(at("tenants/acne"), { recursive: true })
    await writeFile(at("tenants/acne/settings.env"), "A=1\n")
    await untouched(/tenants\/acne: platform\/scopes.json has no such tenant/)
  })
})
