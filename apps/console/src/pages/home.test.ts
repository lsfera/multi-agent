import type { JobView, Run } from "@agent-platform/control-api/types"
import { describe, expect, it } from "vitest"
import { buildSteps, needsManager } from "./home"

// Only the fields the checklist reads; the rest of a job or run plays no part in it.
const job = (
  id: string,
  agentId: string,
  status: JobView["admission"]["status"],
  origin: JobView["origin"] = "console"
) => ({ id, name: id, agentId, origin, admission: { status } }) as unknown as JobView
const run = (agentId: string, over: Partial<Run> = {}) =>
  ({ id: `r-${agentId}`, agentId, status: "succeeded", startedAt: "", requester: "carol", summary: {}, ...over }) as Run

const done = (steps: ReturnType<typeof buildSteps>) => steps.filter((s) => s.done).map((s) => s.id)

describe("build checklist", () => {
  it("starts with tools, and nothing is done on an empty tenant", () => {
    const steps = buildSteps({ tools: 0, agents: [], runs: [], keptTests: 0, jobs: [] })
    expect(steps.map((s) => s.id)).toEqual(["tools", "agent", "try", "test", "job", "admit", "run"])
    expect(done(steps)).toEqual([])
  })
  it("counts only the console's agents and what they did", () => {
    const steps = buildSteps({
      tools: 3,
      agents: ["helper"],
      runs: [
        run("helper", { trial: true }),
        run("helper", { trial: true, summary: { test: "t1" } }), // a test's run is not a trial of the agent
        run("refund-agent") // an agent from git
      ],
      keptTests: 0,
      jobs: [job("helper-job", "helper", "not_admitted"), job("refund-check", "refund-agent", "admitted", "git")]
    })
    expect(done(steps)).toEqual(["tools", "agent", "try", "job"])
    expect(steps.find((s) => s.id === "try")?.status).toBe("1 trial")
  })
  it("is done when an admitted job of the console's agent has run for real", () => {
    const steps = buildSteps({
      tools: 1,
      agents: ["helper"],
      runs: [run("helper", { trial: true }), run("helper")],
      keptTests: 2,
      jobs: [job("helper-job", "helper", "admitted")]
    })
    expect(done(steps)).toEqual(["tools", "agent", "try", "test", "job", "admit", "run"])
  })
  it("does not count a job that changed since it was admitted", () => {
    const steps = buildSteps({
      tools: 1,
      agents: ["helper"],
      runs: [run("helper")],
      keptTests: 0,
      jobs: [job("helper-job", "helper", "stale")]
    })
    expect(done(steps)).not.toContain("admit")
    expect(done(steps)).not.toContain("run")
  })
})

describe("needsManager", () => {
  it("lists jobs to admit, changed ones first", () => {
    const jobs = [job("a", "x", "admitted"), job("b", "x", "not_admitted"), job("c", "x", "stale")]
    expect(needsManager(jobs).map((j) => j.id)).toEqual(["c", "b"])
  })
})
