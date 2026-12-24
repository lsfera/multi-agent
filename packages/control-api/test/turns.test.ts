import { describe, expect, it } from "vitest"
import { runId } from "../src/domain/ids"
import { nextTurns, type Waiting } from "../src/domain/turns"

// Who goes next, in plain values. That the limits hold for any number of API instances is store.contract.test.ts's.
const waits = (id: string, job?: string, jobMax?: number): Waiting => ({ id: runId(id), job, jobMax })
const next = (atWork: Record<string, number>, waiting: Waiting[], tenantMax?: number) => [
  ...nextTurns(new Map(Object.entries(atWork)), waiting, tenantMax)
]

describe("whose turn it is", () => {
  it.each([
    ["nobody waits", {}, [], 3, []],
    ["no limit: all of them", { a: 5 }, [waits("1", "a"), waits("2", "b")], undefined, ["1", "2"]],
    [
      "the tenant's places that are left, oldest first",
      { a: 1 },
      [waits("1", "a"), waits("2", "b"), waits("3", "a")],
      3,
      [
        "1",
        "2"
      ]
    ],
    ["none when the tenant has as many at work as it may", { a: 2, b: 1 }, [waits("1", "c")], 3, []],
    ["none when it has more, as after its limit was lowered", { a: 5 }, [waits("1", "c")], 3, []],
    ["a job that is full does not hold up the others", { a: 2 }, [waits("1", "a", 2), waits("2", "b", 1)], 5, ["2"]],
    [
      "a job's own places run out among those given now",
      {},
      [
        waits("1", "a", 2),
        waits("2", "a", 2),
        waits("3", "a", 2),
        waits("4", "b")
      ],
      undefined,
      ["1", "2", "4"]
    ],
    ["runs of no job share the tenant's places", { "": 1 }, [waits("1"), waits("2")], 2, ["1"]],
    [
      "each run is held to the limit of its own version of the job",
      { a: 2 },
      [waits("1", "a", 2), waits("2", "a", 3)],
      undefined,
      [
        "2"
      ]
    ]
  ])("%s", (_, atWork, waiting, tenantMax, expected) => {
    expect(next(atWork as Record<string, number>, waiting, tenantMax)).toEqual(expected)
  })
})
