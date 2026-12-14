import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { rowDecoder } from "../src/rows"

describe("rowDecoder", () => {
  const decode = rowDecoder({ name: { type: "string" }, age: { type: "number", required: false } })
  const run = (row: unknown) => Effect.runPromise(Effect.result(decode(row)))

  it("keeps declared fields only and leaves out a null optional one", async () => {
    expect(await Effect.runPromise(decode({ name: "a", age: null, extra: 1 }))).toEqual({ name: "a" })
    expect(await Effect.runPromise(decode({ name: "a", age: 3 }))).toEqual({ name: "a", age: 3 })
  })

  it("fails on a missing required or mistyped field", async () => {
    expect((await run({ age: 3 }))._tag).toBe("Failure")
    expect((await run({ name: 1 }))._tag).toBe("Failure")
    expect((await run({ name: "a", age: "3" }))._tag).toBe("Failure")
  })
})
