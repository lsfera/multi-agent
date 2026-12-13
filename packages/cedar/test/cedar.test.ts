import { ConfigProvider, Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { Cedar, CedarLive, makeCedar } from "../src/index"

const schema = `entity User; action "read" appliesTo { principal: User, resource: User, context: {} };`
const allowAll = `permit (principal, action, resource);`
const call = {
  principal: { type: "User", id: "a" },
  action: { type: "Action", id: "read" },
  resource: { type: "User", id: "a" },
  context: {},
  entities: [{ uid: { type: "User", id: "a" }, attrs: {}, parents: [] }]
}

describe("cedar service", () => {
  it("allows with a permitting policy and denies without one", async () => {
    const run = (policies: string) =>
      Effect.runPromise(makeCedar(schema, policies).pipe(Effect.flatMap((c) => c.isAuthorized(call))))
    expect(await run(allowAll)).toBe(true)
    expect(await run("")).toBe(false)
  })

  it("refuses to build from policies that do not validate", async () => {
    const e = await Effect.runPromise(Effect.flip(makeCedar(schema, `permit (principal is Nope, action, resource);`)))
    expect(e._tag).toBe("CedarError")
  })

  it("an invalid request is an error, never an allow", async () => {
    const e = await Effect.runPromise(Effect.flip(
      makeCedar(schema, allowAll).pipe(
        Effect.flatMap((c) => c.isAuthorized({ ...call, action: { type: "Action", id: "unknown" } }))
      )
    ))
    expect(e._tag).toBe("CedarError")
  })

  it("CedarLive reads POLICY_DIR from Config and fails when the files are missing", async () => {
    const provider = ConfigProvider.fromUnknown({ POLICY_DIR: "/nonexistent-policy-dir" })
    const e = await Effect.runPromise(
      Effect.flip(Effect.provide(Cedar, CedarLive.pipe(Layer.provide(ConfigProvider.layer(provider)))))
    )
    expect(e._tag).toBe("CedarError")
  })

  it("CedarLive loads the repo policies by default", async () => {
    await Effect.runPromise(Effect.asVoid(Effect.provide(Cedar, CedarLive)))
  })
})
