import { Effect, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { topicsOf } from "./live"
import { TOPICS } from "./queries"

const read = (lines: ReadonlyArray<string>) =>
  Effect.runPromise(Stream.runCollect(topicsOf(Stream.fromIterable(lines))))

describe("topicsOf", () => {
  it("reads every topic again when the stream is ready, for what was missed while away", async () => {
    expect(await read(["event: ready", "data: {}", ""])).toEqual([TOPICS])
  })
  it("reads the topic a change names, and nothing else", async () => {
    expect(await read(["event: changed", "data: runs", "", "event: changed", "data: approvals", ""])).toEqual([
      ["runs"],
      ["approvals"]
    ])
  })
  it("ignores a word that is not a topic, and data outside a change", async () => {
    expect(await read(["event: changed", "data: secrets", "", "data: runs", "", ": keep-alive", ""])).toEqual([])
  })
  it("forgets the event at the end of its frame", async () => {
    expect(await read(["event: changed", "", "data: runs", ""])).toEqual([])
  })
})
