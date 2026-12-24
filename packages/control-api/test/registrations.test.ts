import type { Agent } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { announced, type OnRecord, UNHEARD_MS } from "../src/domain/registrations"

// Which of the versions counts that a tenant's workers announce, in plain values. That both stores keep to it, for any
// number of API instances, is store.contract.test.ts's; that two real workers do, apps/worker's versions test.
const agent = (version: string) => ({ id: "clerk", tenant: "acme", name: version }) as unknown as Agent
const SECOND = 1000
const MINUTE = 60 * SECOND

/** Workers that say every 15 s what they have served since when, one after the other: what is on record over time. */
const play = (workers: Array<{ version: string; from: number; to?: number }>, until: number, known?: OnRecord) => {
  const seen: Array<[number, string]> = []
  const said = workers
    .flatMap((w, i) => {
      const times: Array<{ at: number; version: string; from: number }> = []
      for (let at = w.from + i; at < Math.min(w.to ?? until, until); at += 15 * SECOND) {
        times.push({ at, version: w.version, from: w.from })
      }
      return times
    })
    .sort((a, b) => a.at - b.at)
  let writes = 0
  for (const { at, from, version } of said) {
    const { keep, standing } = announced(known, agent(version), { forMs: at - from }, at)
    if (keep) writes++
    known = keep ?? known
    if (standing === "changed") seen.push([Math.round(at / SECOND), version])
  }
  return { seen, writes }
}

describe("the version of an agent that counts", () => {
  it("is the one a worker began to serve last, and stays so while the older ones go on announcing theirs", () => {
    const rolling = [
      { version: "one", from: 0, to: 2 * MINUTE },
      { version: "one", from: 0, to: 4 * MINUTE },
      { version: "two", from: 2 * MINUTE },
      { version: "two", from: 4 * MINUTE }
    ]
    expect(play(rolling, 10 * MINUTE).seen).toEqual([[0, "one"], [120, "two"]])
  })

  it("goes back when the older version is put back: its worker began last", () => {
    const back = [
      { version: "one", from: 0 },
      { version: "two", from: MINUTE, to: 2 * MINUTE },
      { version: "one", from: 2 * MINUTE }
    ]
    expect(play(back, 5 * MINUTE).seen).toEqual([[0, "one"], [60, "two"], [120, "one"]])
  })

  it("is an older one again when nobody has announced the newest for a while", () => {
    const gone = [{ version: "one", from: 0 }, { version: "two", from: MINUTE, to: 2 * MINUTE }]
    const { seen } = play(gone, 10 * MINUTE)
    expect(seen.slice(0, 2)).toEqual([[0, "one"], [60, "two"]])
    expect(seen).toHaveLength(3)
    const [at, version] = seen[2]!
    expect(version).toBe("one")
    expect(at * SECOND).toBeGreaterThanOrEqual(2 * MINUTE + UNHEARD_MS - 15 * SECOND)
    expect(at * SECOND).toBeLessThanOrEqual(2 * MINUTE + UNHEARD_MS + 15 * SECOND)
  })

  it("does not turn on which worker is heard first after an outage of the API", () => {
    const known: OnRecord = { agent: agent("two"), since: 100 * SECOND }
    const later = 10 * MINUTE
    const first = announced(known, agent("one"), { forMs: later }, later)
    expect(first.standing).toBe("older")
    const second = announced(first.keep, agent("two"), { forMs: later - 99 * SECOND }, later + SECOND)
    expect(second).toEqual({ standing: "same", keep: { agent: agent("two"), since: 100 * SECOND } })
  })

  it("is written once, not at each announcement", () => {
    const two = [{ version: "one", from: 0 }, { version: "one", from: SECOND }]
    expect(play(two, 10 * MINUTE).writes).toBe(1)
    // What a request takes on its way changes nothing either.
    const known: OnRecord = { agent: agent("one"), since: 0 }
    expect(announced(known, agent("one"), { forMs: MINUTE - 900 }, MINUTE)).toEqual({ standing: "same" })
  })

  it("is not held back for long by a first word that was slow on its way", () => {
    // Under load: a and b begin at 0 with one version, a's word takes 5 s, and by then b goes on to the next.
    const first = announced(undefined, agent("one"), { forMs: 0, by: "a" }, 5 * SECOND).keep!
    const early = announced(first, agent("two"), { forMs: 0, by: "b" }, 5 * SECOND + 100)
    expect(early.standing).toBe("older")
    // The other worker with the first version cannot say when a began, nor can a say that it began later.
    expect(announced(early.keep, agent("one"), { forMs: 15 * SECOND, by: "c" }, 15 * SECOND).keep?.since)
      .toBe(5 * SECOND)
    expect(announced(first, agent("one"), { forMs: 2 * SECOND, by: "a" }, 20 * SECOND)).toEqual({ standing: "same" })
    const corrected = announced(early.keep, agent("one"), { forMs: 20 * SECOND, by: "a" }, 20 * SECOND)
    expect(corrected).toEqual({ standing: "same", keep: { agent: agent("one"), since: 0, by: "a" } })
    expect(announced(corrected.keep, agent("two"), { forMs: 15 * SECOND, by: "b" }, 20 * SECOND + 100).standing)
      .toBe("changed")
  })

  it("is the last word where a worker does not say since when, until one does", () => {
    const old: OnRecord = { agent: agent("one") }
    expect(announced(old, agent("two"), {}, MINUTE).standing).toBe("changed")
    expect(announced(old, agent("two"), { forMs: 0 }, MINUTE).standing).toBe("changed")
    expect(announced({ agent: agent("two"), since: 0 }, agent("one"), {}, MINUTE).standing).toBe("older")
  })
})
