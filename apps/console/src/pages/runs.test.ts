import type { Run } from "@agent-platform/control-api/types"
import { describe, expect, it } from "vitest"
import { nested } from "./RunsPage"

const run = (id: string, startedAt: string, parent?: string) =>
  ({ id, startedAt, ...(parent ? { parent } : {}) }) as Run

describe("the list of runs", () => {
  it("puts members under their lead, newest work first, and leaves alone one whose lead is not shown", () => {
    const listed = nested([
      run("older", "2026-12-16T09:00:00Z"),
      run("lead.1.2", "2026-12-16T10:02:00Z", "lead"),
      run("lead", "2026-12-16T10:00:00Z"),
      run("lead.0.1", "2026-12-16T10:01:00Z", "lead"),
      run("orphan", "2026-12-16T11:00:00Z", "not-shown")
    ])
    expect(listed.map((l) => `${l.run.id}${l.member ? " member" : ""}`)).toEqual([
      "orphan",
      "lead",
      "lead.0.1 member",
      "lead.1.2 member",
      "older"
    ])
  })
})
