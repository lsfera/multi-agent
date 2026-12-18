import { describe, expect, it } from "vitest"
import { cronProblem } from "../src/domain/cron"

describe("cron lines a job may have", () => {
  it.each([
    "0 2 * * *",
    "0 9 * * 1-5",
    "*/15 * * * *",
    "0 8-18/2 * * 1,3,5",
    "30 6 1 * *",
    "0 0 29 2 *",
    "59 23 31 12 6",
    "0 0 31 2 1"
  ])("takes %s", (line) => {
    expect(cronProblem(line)).toBeUndefined()
  })

  it.each([
    ["0 2 * *", "five fields"],
    ["0 2 * * * *", "five fields"],
    ["60 * * * *", "minute must be from 0 to 59"],
    ["0 24 * * *", "hour must be from 0 to 23"],
    ["0 0 0 * *", "day of the month must be from 1 to 31"],
    ["0 0 * 13 *", "month must be from 1 to 12"],
    ["0 0 * * 7", "day of the week must be from 0 to 6"],
    ["0 0 * * MON", "names are not taken"],
    ["@daily", "five fields"],
    ["0 0 ? * *", "names are not taken"],
    ["5/15 * * * *", "write the step after"],
    ["*/0 * * * *", "step of 0"],
    ["0 18-8 * * *", "goes backwards"],
    ["0 0 30 2 *", "never run"],
    ["0 0 31 4,6 *", "never run"]
  ])("refuses %s", (line, why) => {
    expect(cronProblem(line)).toContain(why)
  })
})
