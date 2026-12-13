import type { Role } from "@agent-platform/control-api/types"
import { describe, expect, it } from "vitest"
import { visibleViews } from "./nav"

const user = (roles: Role[]) => ({ id: "u", tenant: "t", roles, displayName: "U" })

describe("visibleViews", () => {
  it("shows one view per role", () => {
    expect(visibleViews(user(["approver"])).map((v) => v.id)).toEqual(["approver", "jobs"])
    expect(visibleViews(user(["operator"])).map((v) => v.id)).toEqual(["operator", "jobs", "catalog", "integrations"])
    expect(visibleViews(user(["tenant_admin"])).map((v) => v.id)).toEqual([
      "jobs",
      "catalog",
      "integrations",
      "keys",
      "admin"
    ])
    expect(visibleViews(user(["manager"])).map((v) => v.id)).toEqual(["jobs", "catalog", "integrations", "keys"])
  })
  it("combines views for multi-role users", () => {
    expect(visibleViews(user(["approver", "operator"])).map((v) => v.id)).toEqual([
      "approver",
      "operator",
      "jobs",
      "catalog",
      "integrations"
    ])
  })
  it("shows nothing without roles", () => {
    expect(visibleViews(user([]))).toEqual([])
  })
})
