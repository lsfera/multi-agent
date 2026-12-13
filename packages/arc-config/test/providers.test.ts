import { Effect, Option, Redacted } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { configProvider, secretsProvider } from "../src"
import { contract } from "./contract"

const run = Effect.runPromise
const failure = <A, E>(e: Effect.Effect<A, E>) => run(Effect.flip(e))
const nowhere = { documents: {}, folders: {} }

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "config-"))
  await mkdir(join(dir, "jobs"))
  await writeFile(join(dir, "scopes.json"), `{"a":1}`)
  await writeFile(join(dir, "jobs", "b.job.json"), "{}")
  await writeFile(join(dir, "jobs", "a.job.json"), "{}")
  await writeFile(join(dir, "kb-reader"), "from-file")
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe("providers", () => {
  it("file config", async () => {
    const files = { documents: { "scopes.json": join(dir, "scopes.json") }, folders: { jobs: join(dir, "jobs") } }
    await contract(await run(configProvider(files, {})))
  })

  it("env config", async () => {
    const bundle = { "scopes.json": { a: 1 }, "jobs/a.job.json": {}, "jobs/b.job.json": {} }
    await contract(
      await run(configProvider(nowhere, { CONFIG_PROVIDER: "env", PLATFORM_CONFIG: JSON.stringify(bundle) }))
    )
  })

  it("secrets come from the provider that is named, and only from it", async () => {
    const env = { SECRET_KB_READER: "from-env", SECRETS_DIR: dir }
    const value = async (e: Record<string, string>) =>
      Redacted.value((await run((await run(secretsProvider(e))).get("kb-reader")))[0]!)
    expect(await value(env)).toBe("from-env")
    expect(await value({ ...env, SECRETS_PROVIDER: "file" })).toBe("from-file")
  })

  it("refuses an unknown or half-configured provider", async () => {
    expect((await failure(secretsProvider({ SECRETS_PROVIDER: "vault" }))).message).toMatch(/unknown/)
    expect((await failure(secretsProvider({ SECRETS_PROVIDER: "file" }))).message).toMatch(/SECRETS_DIR/)
    expect((await failure(configProvider(nowhere, { CONFIG_PROVIDER: "toString" }))).message).toMatch(/unknown/)
    expect((await failure(configProvider(nowhere, { CONFIG_PROVIDER: "env", PLATFORM_CONFIG: "{" }))).message)
      .toMatch(/not_json/)
  })
})
