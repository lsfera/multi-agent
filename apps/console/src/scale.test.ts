import { expect, it } from "vitest"
import { marksOf, named, tookText } from "./scale"

it("says a time as a person does", () => {
  const said = [0, 0.4, 4.24, 5, 9.96, 59.6, 60, 200, 3600, 7500, 86_399, 90_000, 280_800].map((s) =>
    tookText(s).replaceAll("\u00a0", " ")
  )
  expect(said).toEqual([
    "0 s",
    "under 1 s",
    "4.2 s",
    "5 s",
    "10 s",
    "1 min",
    "1 min",
    "3 min 20 s",
    "1 h",
    "2 h 5 min",
    "1 day",
    "1 day 1 h",
    "3 days 6 h"
  ])
})

it("marks an axis with a few round numbers, up to the highest value or just over it", () => {
  expect(marksOf(0, "count")).toEqual([0, 1])
  expect(marksOf(3, "count")).toEqual([0, 1, 2, 3])
  expect(marksOf(7, "count")).toEqual([0, 2, 4, 6, 8])
  expect(marksOf(1234, "count")).toEqual([0, 500, 1000, 1500])
  expect(marksOf(100, "time")).toEqual([0, 30, 60, 90, 120])
  expect(marksOf(40 * 86_400, "time").at(-1)).toBe(40 * 86_400)
  for (let max = 1; max < 1e9; max = Math.ceil(max * 1.7)) {
    for (const of of ["count", "time"] as const) {
      for (const most of [2, 4]) {
        const marks = marksOf(max, of, most)
        expect(marks.length, `${max} ${of}`).toBeLessThanOrEqual(most + 1)
        expect(marks.at(-1)).toBeGreaterThanOrEqual(max)
        expect(marks.at(-2)).toBeLessThan(max)
      }
    }
  }
})

it("names some of the places of an axis, the last always", () => {
  expect(named(7).filter(Boolean)).toHaveLength(4)
  expect(named(90).filter(Boolean)).toHaveLength(5)
  for (const n of [1, 7, 12, 24, 30, 90]) expect(named(n).at(-1)).toBe(true)
})
