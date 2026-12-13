import { Effect, Redacted } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { envSecrets, fileSecrets, requireSecret, type SecretStore, staticSecrets } from "../src"

const values = (s: SecretStore, name: string) => Effect.runPromise(s.get(name)).then((v) => v.map(Redacted.value))
const failure = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(e))

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "secrets-"))
  await writeFile(join(dir, "tickets-hook"), "current\n")
  await writeFile(join(dir, "tickets-hook.next"), "next")
  await writeFile(join(dir, "empty"), "\n")
  await mkdir(join(dir, "broken"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe("secret stores", () => {
  it("environment: maps the name, newest first", async () => {
    const s = envSecrets({ SECRET_TICKETS_HOOK: "current", SECRET_TICKETS_HOOK_NEXT: "next" })
    expect(await values(s, "tickets-hook")).toEqual(["current", "next"])
    expect(await values(s, "other")).toEqual([])
  })

  it("directory: reads the files, absent and empty are not configured", async () => {
    const s = fileSecrets(dir)
    expect(await values(s, "tickets-hook")).toEqual(["current", "next"])
    expect(await values(s, "other")).toEqual([])
    expect(await values(s, "empty")).toEqual([])
  })

  it("directory: a store that cannot answer fails instead of looking empty", async () => {
    expect(await failure(fileSecrets(dir).get("broken"))).toMatchObject({ reason: "unreadable" })
  })

  it("refuses names that could leave the directory", async () => {
    for (const name of ["..", "../x", "a/b", ".hidden", ""]) {
      expect(await failure(fileSecrets(dir).get(name))).toMatchObject({ reason: "invalid_name" })
    }
  })

  it("requireSecret fails when nothing is configured", async () => {
    expect(await failure(requireSecret(staticSecrets({}), "x"))).toMatchObject({ _tag: "SecretMissing" })
  })
})
