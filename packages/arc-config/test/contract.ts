import { Effect, Option } from "effect"
import { expect } from "vitest"
import type { ConfigSource } from "../src"

const run = Effect.runPromise

/** What every config provider must do. */
export const contract = async (source: ConfigSource) => {
  expect(JSON.parse(Option.getOrThrow(await run(source.read("scopes.json"))))).toEqual({ a: 1 })
  expect(Option.isNone(await run(source.read("other.json")))).toBe(true)
  expect(await run(source.list("jobs"))).toEqual(["a.job.json", "b.job.json"])
  expect(await run(source.list("other"))).toEqual([])
  expect(Option.isSome(await run(source.read("jobs/a.job.json")))).toBe(true)
  expect(Option.isNone(await run(source.read("jobs/../scopes.json")))).toBe(true)
  // A folder for each tenant, with folders in it.
  expect(await run(source.list("tenants"))).toEqual(["acme"])
  expect(await run(source.list("tenants/acme/jobs"))).toEqual(["c.job.json"])
  expect(Option.isSome(await run(source.read("tenants/acme/jobs/c.job.json")))).toBe(true)
  expect(await run(source.list("tenants/acme/agents"))).toEqual([])
  expect(await run(source.list("tenants/globex/jobs"))).toEqual([])
  expect(await run(source.list("tenants/../jobs"))).toEqual([])
  expect(Option.isNone(await run(source.read("tenants/acme/../../scopes.json")))).toBe(true)
}
