import { TenantIdSchema } from "@agent-platform/contracts"
import type { Role } from "@agent-platform/control-api/types"
import { describe, expect, it } from "vitest"
import { visibleViews } from "./nav"

const user = (roles: Role[]) => ({ id: "u", tenant: TenantIdSchema.make("t"), roles, displayName: "U" })
const ids = (roles: Role[]) => visibleViews(user(roles)).map((v) => v.id)

describe("visibleViews", () => {
  it("shows one view per role, each role's work first", () => {
    expect(ids(["approver"])).toEqual(["approver", "operator", "chat", "jobs"])
    expect(ids(["operator"])).toEqual(["operator", "chat", "integrations", "catalog", "agents", "jobs"])
    expect(ids(["tenant_admin"])).toEqual([
      "home",
      "operator",
      "chat",
      "integrations",
      "catalog",
      "agents",
      "jobs",
      "keys",
      "admin"
    ])
    expect(ids(["manager"])).toEqual(["home", "chat", "integrations", "catalog", "agents", "jobs", "keys"])
  })
  it("combines views for multi-role users", () => {
    expect(ids(["approver", "operator"])).toEqual([
      "approver",
      "operator",
      "chat",
      "integrations",
      "catalog",
      "agents",
      "jobs"
    ])
  })
  it("shows nothing without roles", () => {
    expect(visibleViews(user([]))).toEqual([])
  })
})
