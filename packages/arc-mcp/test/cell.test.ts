import { Effect, Ref } from "effect"
import { describe, expect, it } from "vitest"
import { connectionCell } from "../src/cell"

// The cell's rules, step by step. The same cell over a real MCP server is in mcp.test.ts ("a dropped server").

interface Conn {
  readonly n: number
}

/** A cell over numbered connections that writes what it opens and closes to `log`. */
const tracked = (log: Ref.Ref<ReadonlyArray<string>>) => {
  let opened = 0
  let hungUp: (c: Conn) => void = () => {}
  const note = (line: string) => Ref.update(log, (l) => [...l, line])
  return Effect.map(
    connectionCell<Conn, never>({
      open: (onHangUp) =>
        Effect.gen(function*() {
          hungUp = onHangUp
          opened += 1
          const c = { n: opened }
          yield* Effect.yieldNow // lets calls that arrive together overlap
          yield* note(`open ${c.n}`)
          return c
        }),
      close: (c) => note(`close ${c.n}`)
    }),
    (cell) => ({ ...cell, hangUp: (c: Conn) => hungUp(c) })
  )
}

const run = <A>(body: (log: Ref.Ref<ReadonlyArray<string>>) => Effect.Effect<A, never, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.gen(function*() {
    const log = yield* Ref.make<ReadonlyArray<string>>([])
    const value = yield* Effect.scoped(body(log))
    return { value, log: yield* Ref.get(log) }
  }))

describe("a connection cell", () => {
  it("leaves the replacement open when a call on the old connection fails late", async () => {
    const out = await run((log) =>
      Effect.gen(function*() {
        const cell = yield* tracked(log)
        const first = yield* cell.get
        yield* cell.drop(first) // a call on it failed
        const second = yield* cell.get // the next call opens another
        yield* cell.drop(first) // another call on the first one fails after that
        const third = yield* cell.get
        return third === second
      })
    )
    expect(out).toEqual({ value: true, log: ["open 1", "close 1", "open 2", "close 2"] })
  })

  it("opens one connection for calls that find none at the same time", async () => {
    const out = await run((log) =>
      Effect.gen(function*() {
        const cell = yield* tracked(log)
        const got = yield* Effect.all([cell.get, cell.get, cell.get], { concurrency: "unbounded" })
        return got.map((c) => c.n)
      })
    )
    expect(out).toEqual({ value: [1, 1, 1], log: ["open 1", "close 1"] })
  })

  it("opens another after a hang-up, without closing the one that hung up", async () => {
    const out = await run((log) =>
      Effect.gen(function*() {
        const cell = yield* tracked(log)
        const first = yield* cell.get
        cell.hangUp(first)
        const second = yield* cell.get
        return second.n
      })
    )
    expect(out).toEqual({ value: 2, log: ["open 1", "open 2", "close 2"] })
  })
})
