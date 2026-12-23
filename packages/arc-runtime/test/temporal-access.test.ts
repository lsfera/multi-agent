import { ConfigProvider, Duration, Effect, Option, Redacted } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BadTemporalAccess, connectionTo, openTemporal, type ReadCredential, renewal, temporalAccess } from "../src"

// How the API and the workers reach Temporal, from their settings. What a server makes of it is tested where one runs
// (control-api and the worker).

let dir = ""
let ca = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "access-"))
  ca = join(dir, "ca.pem")
  await writeFile(ca, "an authority")
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const given = (value: string): ReadCredential => Effect.succeedSome(Redacted.make(value))
const made = (env: Record<string, string>, credential: ReadCredential = Effect.succeedNone) =>
  temporalAccess(credential).pipe(
    Effect.flatMap(connectionTo),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.runPromise
  )
const TEMPORAL_ADDRESS = "temporal.example:7233"

describe("the settings of a connection to Temporal", () => {
  it("is a plain one to this machine when nothing is set, also when settings are there and empty", async () => {
    const plain = { address: "localhost:7233", tls: false }
    expect(await made({})).toEqual(plain)
    expect(await made({ TEMPORAL_ADDRESS: "", TEMPORAL_TLS: "", TEMPORAL_TLS_CA: "" })).toEqual(plain)
    expect(await Effect.runPromise(connectionTo(openTemporal()))).toEqual(plain)
  })

  it("sends a credential over TLS unless it is told that there is none", async () => {
    expect(await made({ TEMPORAL_ADDRESS }, given("key"))).toEqual({
      address: TEMPORAL_ADDRESS,
      tls: true,
      apiKey: "key"
    })
    expect(await made({ TEMPORAL_ADDRESS, TEMPORAL_TLS: "off" }, given("key"))).toMatchObject({ tls: false })
    expect(await made({ TEMPORAL_ADDRESS, TEMPORAL_TLS: "on" })).toEqual({ address: TEMPORAL_ADDRESS, tls: true })
  })

  it("checks the server's certificate with the authority it is given, which asks for TLS by itself", async () => {
    const tls = { serverRootCACertificate: Buffer.from("an authority") }
    expect(await made({ TEMPORAL_ADDRESS, TEMPORAL_TLS_CA: ca })).toEqual({ address: TEMPORAL_ADDRESS, tls })
  })

  it.each([
    ["a TEMPORAL_TLS it does not know", { TEMPORAL_TLS: "true" }, "TEMPORAL_TLS is on or off"],
    ["an authority that is not there", { TEMPORAL_TLS_CA: "/nowhere/ca.pem" }, "TEMPORAL_TLS_CA cannot be read"],
    ["an authority and no TLS", { TEMPORAL_TLS_CA: "/x", TEMPORAL_TLS: "off" }, "set one of them"],
    ["TLS to an IP address", { TEMPORAL_TLS: "on", TEMPORAL_ADDRESS: "10.0.0.7:7233" }, "must be a name"],
    ["TLS to an IPv6 address", { TEMPORAL_TLS: "on", TEMPORAL_ADDRESS: "[::1]:7233" }, "must be a name"],
    ["a check that never comes", { TEMPORAL_CHECK_SECONDS: "0" }, "TEMPORAL_CHECK_SECONDS"]
  ])("refuses %s", async (_, env, reason) => {
    await expect(made({ TEMPORAL_ADDRESS, ...env })).rejects.toThrow(reason)
  })

  it("does not go on without a credential it cannot read", async () => {
    await expect(made({}, Effect.fail("the store is down"))).rejects.toThrow("the store is down")
  })

  it("looks at the credential every 30 seconds, or as often as it is told", async () => {
    const check = (env: Record<string, string>) =>
      temporalAccess(Effect.succeedNone).pipe(
        Effect.map((a) => Duration.toSeconds(Duration.fromInputUnsafe(a.check))),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
        Effect.runPromise
      )
    expect([await check({}), await check({ TEMPORAL_CHECK_SECONDS: "5" })]).toEqual([30, 5])
  })
})

describe("renewing the credential of a live connection", () => {
  /** A store whose secret the test changes, and what the connection was given. */
  const setup = async (first: string | undefined) => {
    let secret: () => ReturnType<typeof read> = () => read(first)
    const read = (value: string | undefined): Effect.Effect<Option.Option<Redacted.Redacted<string>>, unknown> =>
      Effect.succeed(Option.map(Option.fromUndefinedOr(value), Redacted.make))
    const access = { ...openTemporal(), credential: Effect.suspend(() => secret()) }
    const connection = await Effect.runPromise(connectionTo(access))
    const handed: string[] = []
    let refuses = false
    const look = renewal(access, connection, async (credential) => {
      if (refuses) throw new BadTemporalAccess({ reason: "closed" })
      handed.push(credential)
    })
    return {
      handed,
      look: () => Effect.runPromise(look),
      becomes: (value: string | undefined) => void (secret = () => read(value)),
      fails: () => void (secret = () => Effect.fail("the store is down")),
      refuse: (now: boolean) => void (refuses = now)
    }
  }

  it("hands over a changed one, once", async () => {
    const t = await setup("first")
    await t.look()
    expect(t.handed).toEqual([])
    t.becomes("second")
    await t.look()
    await t.look()
    expect(t.handed).toEqual(["second"])
  })

  it("keeps the last one while the store has none or does not answer, and takes the next", async () => {
    const t = await setup("first")
    t.becomes(undefined)
    await t.look()
    t.fails()
    await t.look()
    expect(t.handed).toEqual([])
    t.becomes("second")
    await t.look()
    expect(t.handed).toEqual(["second"])
  })

  it("tries again with one the connection did not take", async () => {
    const t = await setup("first")
    t.becomes("second")
    t.refuse(true)
    await t.look()
    t.refuse(false)
    await t.look()
    expect(t.handed).toEqual(["second"])
  })

  it("gives none to a connection made without one, which may have no TLS", async () => {
    const t = await setup(undefined)
    t.becomes("late")
    await t.look()
    expect(t.handed).toEqual([])
  })
})
