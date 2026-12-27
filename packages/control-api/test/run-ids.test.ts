import { readRunId } from "@agent-platform/contracts"
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { jobId, runId } from "../src/domain/ids"
import { a2aRunId, hookRunId, jobOfRun, manualRunId, testRunId } from "../src/domain/run-ids"

const TIME = "2026-12-24T08:00:00Z"

describe("the job a run's id names", () => {
  // The last three hold what the end of an id looks like, so only reading from the end tells them apart.
  it.each([
    "digest",
    "acme-digest",
    "x-1",
    "job-y",
    "digest-2026-12-24",
    `a-${"0".repeat(32)}`,
    "b-00000000-0000-0000-0000-000000000000"
  ])("is read back from every way a run of %s starts", (name) => {
    const job = jobId(name)
    const ids = [
      manualRunId(job, randomUUID()),
      testRunId(job, randomUUID()),
      hookRunId(job, "evt_1"),
      a2aRunId(job, "acme\0ordering\0m-1"),
      runId(`job-${job}-${TIME}`),
      runId(`@supply-a.job-${job}-${TIME}`)
    ]
    for (const id of ids) {
      expect(jobOfRun(id), id).toBe(name)
      // A member of its team, and a member of that member's.
      expect(jobOfRun(runId(`${id}.3.1`)), id).toBe(name)
      expect(jobOfRun(runId(`${id}.3.1.0.2`)), id).toBe(name)
    }
  })

  it("leaves a few signs that tell the run from the others", () => {
    const [job, unique] = [jobId("trip-chat"), "83b306b1-6aa7-489b-8a3f-e4eecb1c3f30"]
    expect(readRunId(manualRunId(job, unique))).toEqual({
      job,
      mark: "83b306b1",
      short: "run-trip-chat-83b306b1"
    })
    expect(readRunId(`${testRunId(job, unique)}.3.1`)).toMatchObject({
      mark: "83b306b1.3.1",
      short: "test-trip-chat-83b306b1.3.1"
    })
    expect(readRunId(hookRunId(job, "evt_1")).short).toMatch(/^hook-trip-chat-[0-9a-f]{8}$/)
    expect(readRunId(`trial-stock-assistant-${unique}`)).toEqual({
      mark: "83b306b1",
      short: "trial-stock-assistant-83b306b1"
    })
    // A time is short as it is, and an id nothing here makes says only itself.
    expect(readRunId(`job-digest-${TIME}`)).toEqual({ job: "digest", mark: TIME, short: `job-digest-${TIME}` })
    expect(readRunId("run-1")).toEqual({ short: "run-1" })
  })

  it("is none for a run of no job, or an id nothing here makes", () => {
    for (
      const id of [
        `trial-stock-assistant-${randomUUID()}`,
        `replay-stock-assistant-t1-${randomUUID()}`,
        "run-1",
        `job-digest-${TIME}x`,
        `run-digest-${TIME}`
      ]
    ) {
      expect(jobOfRun(runId(id)), id).toBeUndefined()
    }
  })
})
