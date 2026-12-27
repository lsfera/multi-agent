// The operator's command as it is run, against a server that checks its callers with the settings this repository gives
// for one (deploy/temporal/server.yaml): the keys it makes are the ones the server knows them by.
import { type GuardedTemporal, startGuardedTemporal } from "@agent-platform/testing"
import { Connection } from "@temporalio/client"
import { execFile } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { keyIdOf } from "../src/keys"

const PERMISSION_DENIED = 7
const main = new URL("../src/main.ts", import.meta.url).pathname

let dir = ""
let keys = ""
let temporal: GuardedTemporal
let env: Record<string, string> = {}

const withEnv = (more: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: number; out: string; said: string }>((resolve) =>
    execFile(
      process.execPath,
      ["--import", "tsx", main, ...args],
      { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env, ...more } },
      (e, out, said) => resolve({ code: e === null ? 0 : Number(e.code), out, said: said.trim() })
    )
  )
const command = (...args: string[]) => withEnv({}, ...args)
const jwks = async () => JSON.parse(await readFile(join(keys, "jwks.json"), "utf8")) as { keys: Array<{ kid: string }> }
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString())
const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8)

/** What the server says of a namespace to whoever holds the token: "ok", or the code it refuses with. */
const asks = async (token: string, namespace: string) => {
  const connection = await Connection.connect({
    address: temporal.address,
    tls: { serverRootCACertificate: Buffer.from(temporal.ca) },
    apiKey: token.trim()
  }).catch((e) => e as Error)
  if (connection instanceof Error) return "not let in"
  try {
    await connection.workflowService.describeNamespace({ namespace })
    return "ok"
  } catch (e) {
    return (e as { code: number }).code
  } finally {
    await connection.close()
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "temporal-access-"))
  keys = join(dir, "keys")
  temporal = await startGuardedTemporal()
  await writeFile(join(dir, "ca.pem"), temporal.ca)
  await writeFile(join(dir, "scopes.json"), JSON.stringify({ tenants: { acme: {}, globex: {} } }))
  env = {
    TEMPORAL_KEYS: keys,
    TEMPORAL_NAMESPACE: "agents-{tenant}",
    TEMPORAL_ADDRESS: temporal.address,
    TEMPORAL_TLS_CA: join(dir, "ca.pem"),
    SCOPES_FILE: join(dir, "scopes.json")
  }
}, 180_000)
afterAll(async () => {
  await temporal?.stop()
  await rm(dir, { recursive: true, force: true })
})

describe("before there is a key", () => {
  it("signs nothing", async () => {
    expect(await command("token", "acme")).toMatchObject({ code: 1, out: "", said: expect.stringContaining("key new") })
    expect(await command("key", "list")).toMatchObject({ code: 0, said: expect.stringContaining("no key") })
  }, 60_000)
})

describe("a server of one's own, set up with the command", () => {
  let acme = ""
  let api = ""

  it("makes a key only its owner can read, and a set of public ones", async () => {
    expect((await command("key", "new")).code).toBe(0)
    const { keys: [key] } = await jwks()
    expect(await mode(join(keys, `${key!.kid}.pem`))).toBe("600")
    expect(Object.keys(key!).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]) // no private part
    expect((await readdir(keys)).sort()).toEqual([`${key!.kid}.pem`, "jwks.json"].sort()) // nothing half-written

    expect(await command("namespace", "acme")) // the server does not have it yet
      .toMatchObject({ code: 1, out: "", said: expect.stringContaining("refuses the signing key") })
    await temporal.setKeys(await jwks())
  }, 60_000)

  it("makes a namespace for a tenant of scopes.json, once", async () => {
    await vi.waitFor(
      async () =>
        expect(await command("namespace", "acme", "--retention-days", "7"))
          .toMatchObject({ code: 0, out: "", said: "made agents-acme, which keeps a run 7 days after its end" }),
      { timeout: 60_000, interval: 1000 }
    )
    expect((await command("namespace", "acme")).said).toBe("agents-acme is there already")
    expect((await command("namespace", "globex")).code).toBe(0)
    expect(await command("namespace", "acmee"))
      .toMatchObject({ code: 1, said: `no tenant "acmee" in scopes.json, which has acme, globex` })
    const admin = await Connection.connect({
      address: temporal.address,
      tls: { serverRootCACertificate: Buffer.from(temporal.ca) },
      apiKey: temporal.token(["temporal-system:admin"])
    })
    const { config } = await admin.workflowService.describeNamespace({ namespace: "agents-acme" })
    await admin.close()
    expect(Number(config!.workflowExecutionRetentionTtl!.seconds)).toBe(7 * 86_400)
  }, 120_000)

  it("deletes the namespace of a tenant that is gone, with its runs, and of no other", async () => {
    await writeFile(join(dir, "scopes.json"), JSON.stringify({ tenants: { acme: {}, globex: {}, gone: {} } }))
    expect((await command("namespace", "gone")).code).toBe(0)
    const { out: token } = await command("token", "gone")
    await vi.waitFor(async () => expect(await asks(token, "agents-gone")).toBe("ok"), {
      timeout: 20_000,
      interval: 500
    })
    expect(await command("forget", "gone")).toMatchObject({
      code: 1,
      said: "scopes.json has gone: take it out there first"
    })
    await writeFile(join(dir, "scopes.json"), JSON.stringify({ tenants: { acme: {}, globex: {} } }))
    expect(await command("forget", "gone")).toMatchObject({
      code: 0,
      said: "deleted agents-gone, with every run in it"
    })
    await vi.waitFor(async () => expect(await asks(token, "agents-gone")).not.toBe("ok"), {
      timeout: 30_000,
      interval: 500
    })
    expect((await command("forget", "gone")).said).toBe("there is no agents-gone")
    expect((await command("forget", "default/../x")).code).toBe(1)
    const { out: other } = await command("token", "acme")
    expect(await asks(other, "agents-acme")).toBe("ok")
  }, 90_000)

  it("gives a worker a credential for its tenant's namespace, and the API one for all", async () => {
    const worker = await command("token", "acme")
    expect(worker).toMatchObject({ code: 0, said: expect.stringMatching(/^opens agents-acme until \d{4}-\d\d-\d\d$/) })
    acme = worker.out
    expect(acme).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+\n$/) // nothing else, as it is piped to where it is kept
    const claims = claimsOf(acme)
    expect(claims).toMatchObject({ sub: "worker-acme", permissions: ["agents-acme:write"] })
    expect(claims.exp - claims.iat).toBe(90 * 86_400)
    api = (await command("token", "--api", "--days", "10")).out
    expect(claimsOf(api).permissions).toEqual(["agents-acme:write", "agents-globex:write"])
    expect(claimsOf(api).exp - claimsOf(api).iat).toBe(10 * 86_400)

    expect([await asks(acme, "agents-acme"), await asks(acme, "agents-globex")]).toEqual(["ok", PERMISSION_DENIED])
    expect([await asks(api, "agents-acme"), await asks(api, "agents-globex")]).toEqual(["ok", "ok"])
    expect(await asks(api, "temporal-system")).toBe(PERMISSION_DENIED) // it administers nothing
  }, 120_000)

  it("writes a credential to a file whole, for its owner only", async () => {
    const out = join(dir, "secrets", "temporal")
    const first = await command("token", "acme", "--out", out)
    expect(first).toMatchObject({ code: 0, out: "" })
    expect(await mode(out)).toBe("600")
    expect(claimsOf(await readFile(out, "utf8")).sub).toBe("worker-acme")
    await command("token", "--api", "--out", out)
    expect(claimsOf(await readFile(out, "utf8")).sub).toBe("control-api")
    expect(await readdir(join(dir, "secrets"))).toEqual(["temporal"])
  }, 60_000)

  it("replaces a key without a gap, and has the server refuse what the old one signed", async () => {
    const [old] = (await jwks()).keys
    expect(await command("key", "retire", old!.kid))
      .toMatchObject({ code: 1, said: expect.stringContaining("is the key that signs") })

    await command("key", "new")
    const [, now] = (await jwks()).keys
    expect((await command("key", "list")).said).toBe(`${old!.kid}\n${now!.kid}  signs`)
    await temporal.setKeys(await jwks())
    const renewed = (await command("token", "acme")).out
    await vi.waitFor(async () => expect(await asks(renewed, "agents-acme")).toBe("ok"), { timeout: 60_000 })
    expect(await asks(acme, "agents-acme")).toBe("ok") // both, while the workers are given the new one

    expect((await command("key", "retire", old!.kid)).code).toBe(0)
    expect(await readdir(keys)).not.toContain(`${old!.kid}.pem`)
    await temporal.setKeys(await jwks())
    await vi.waitFor(async () => expect(await asks(acme, "agents-acme")).not.toBe("ok"), { timeout: 60_000 })
    expect(await asks(renewed, "agents-acme")).toBe("ok")
    expect((await command("key", "retire", old!.kid)).code).toBe(1)
  }, 180_000)
})

describe("a key's id", () => {
  it("is never taken for an option", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => keyIdOf(String(i), "AQAB"))
    expect(ids.filter((id) => !/^[A-Za-z0-9_][A-Za-z0-9_-]{15}$/.test(id))).toEqual([])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("that begins with a dash, as some did, still names a key to retire", async () => {
    const folder = await mkdtemp(join(dir, "dashed-"))
    const key = (kid: string) => ({ kid, kty: "RSA", n: "n", e: "AQAB", use: "sig", alg: "RS256" })
    await writeFile(join(folder, "jwks.json"), JSON.stringify({ keys: [key("-e3kZp0aQ7Lw9xYb"), key("signs-now")] }))
    expect(await command("key", "retire", "--keys", folder, "--", "-e3kZp0aQ7Lw9xYb")).toMatchObject({ code: 0 })
    expect(await command("key", "list", "--keys", folder)).toMatchObject({ said: "signs-now  signs" })
  }, 30_000)
})

describe("what it refuses", () => {
  it.each([
    [["token"], "token --api"],
    [["token", "acme", "--api"], "token --api"],
    [["token", "acme", "globex"], "token --api"],
    [["token", "acme", "--days", "0"], "--days is a whole number from 1 to 366"],
    [["token", "acme", "--days", "400"], "--days is a whole number from 1 to 366"],
    [["token", "acme", "--days", "1.5"], "--days is a whole number from 1 to 366"],
    [["token", "initech"], `no tenant "initech"`],
    [["key", "retire", "../../etc"], "no key ../../etc"],
    [["key", "burn"], "key retire"],
    [["token", "acme", "--dayz", "3"], "--dayz"]
  ])("%j", async (args, reason) => {
    expect(await command(...args)).toMatchObject({ code: 1, out: "", said: expect.stringContaining(reason) })
  }, 30_000)

  it("tenants that share a namespace, and a place for the keys nobody named", async () => {
    expect(await withEnv({ TEMPORAL_NAMESPACE: "default" }, "token", "acme"))
      .toMatchObject({ code: 1, out: "", said: expect.stringContaining("must have {tenant}") })
    expect(await withEnv({ TEMPORAL_KEYS: "" }, "key", "new"))
      .toMatchObject({ code: 1, said: expect.stringContaining("TEMPORAL_KEYS") })
  }, 30_000)

  it("a set of keys it cannot read, rather than starting a new one over it", async () => {
    const folder = await mkdtemp(join(dir, "broken-"))
    await writeFile(join(folder, "jwks.json"), `{"keys":[{"kid":"x"}]}`)
    expect(await command("key", "new", "--keys", folder)).toMatchObject({ code: 1 })
    expect(await readFile(join(folder, "jwks.json"), "utf8")).toBe(`{"keys":[{"kid":"x"}]}`)
  }, 30_000)
})
