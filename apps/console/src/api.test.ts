import { JobsSchema, MeSchema, RunDetailSchema } from "@agent-platform/contracts"
import { describe, expect, it, vi } from "vitest"
import { ApiError, ApprovalsSchema, decodeAnswer, RunsSchema } from "./api"

const run = {
  id: "r1",
  tenant: "t",
  agentId: "a",
  status: "running",
  startedAt: "2026-01-01",
  requester: "u",
  summary: {}
}

describe("decodeAnswer", () => {
  it("passes an answer that fits", () => {
    expect(decodeAnswer(RunsSchema, [run])).toEqual([run])
  })
  it("rejects an answer that does not, as an ApiError", () => {
    expect(() => decodeAnswer(RunsSchema, [{ ...run, status: "bogus" }])).toThrow(ApiError)
    expect(() => decodeAnswer(RunsSchema, { error: "x" })).toThrow(ApiError)
    expect(() => decodeAnswer(ApprovalsSchema, [{ id: "a" }])).toThrow(ApiError)
  })
  it("reads a run detail, and refuses one with a malformed event", () => {
    const detail = { run, audit: [], events: [], approvals: [], canKill: false, trace: { id: "t" } }
    expect(decodeAnswer(RunDetailSchema, detail).run.id).toBe("r1")
    expect(() => decodeAnswer(RunDetailSchema, { ...detail, events: [{ kind: "nope" }] })).toThrow(ApiError)
  })

  it("keeps the issue: logged to the console and held as the error's cause, with a short message", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      decodeAnswer(MeSchema, { user: { id: "u" } })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError)
      expect((e as ApiError).message).toBe("The server's answer was not in the expected shape")
      expect((e as ApiError).cause).toBeDefined()
    }
    expect(log).toHaveBeenCalledOnce()
    log.mockRestore()
  })
  it("reads the other views too, and refuses a malformed one", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const me = {
      user: { id: "u", tenant: "acme", roles: ["manager"], displayName: "U" },
      settings: { tenant: "acme", separationOfDuties: true, amountCapped: true, amountCap: 1000 }
    }
    expect(decodeAnswer(MeSchema, me).user.roles).toEqual(["manager"])
    expect(() => decodeAnswer(MeSchema, { ...me, user: { ...me.user, roles: ["root"] } })).toThrow(ApiError)
    expect(decodeAnswer(JobsSchema, [])).toEqual([])
    expect(() => decodeAnswer(JobsSchema, [{ id: "j" }])).toThrow(ApiError)
    log.mockRestore()
  })
})
