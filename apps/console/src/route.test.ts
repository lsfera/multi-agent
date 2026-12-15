import { TenantIdSchema } from "@agent-platform/contracts"
import type { Role } from "@agent-platform/control-api/types"
import { describe, expect, it } from "vitest"
import { formatRoute, parseRoute, type Route, routeFor, runHref, titleOf } from "./route"

const user = (roles: Role[]) => ({ id: "u", tenant: TenantIdSchema.make("t"), roles, displayName: "U" })

describe("routes", () => {
  it("reads and writes every page's address", () => {
    const routes: Route[] = [
      { view: "home" },
      { view: "approver" },
      { view: "operator" },
      { view: "operator", run: "run-1" },
      { view: "chat" },
      { view: "chat", run: "run-2" },
      { view: "chat", job: "travel-chat" },
      { view: "integrations" },
      { view: "admin" }
    ]
    for (const r of routes) expect(parseRoute(formatRoute(r))).toEqual(r)
    expect(formatRoute({ view: "operator", run: "run-1" })).toBe("#/runs/run-1")
    expect(formatRoute({ view: "admin" })).toBe("#/settings")
    expect(runHref("run 1/x")).toBe("#/runs/run%201%2Fx")
    expect(parseRoute("#/runs/run%201%2Fx")).toEqual({ view: "operator", run: "run 1/x" })
  })
  it("refuses what is not an address of a page", () => {
    for (const hash of ["", "#", "#/", "#/nowhere", "#/jobs/x", "#/runs/a/b", "#/runs/%E0%A4%A", "#/admin"]) {
      expect(parseRoute(hash)).toBeUndefined()
    }
    expect(parseRoute("#/runs/")).toEqual({ view: "operator" })
  })
  it("sends a person to their first page when the address is not theirs", () => {
    expect(routeFor(user(["operator"]), undefined)).toEqual({ view: "operator" })
    expect(routeFor(user(["operator"]), { view: "admin" })).toEqual({ view: "operator" })
    expect(routeFor(user(["tenant_admin"]), { view: "admin" })).toEqual({ view: "admin" })
    // A run's page is for whoever may read the run, which the API decides: a manager opens test runs.
    expect(routeFor(user(["manager"]), { view: "operator", run: "r" })).toEqual({ view: "operator", run: "r" })
    expect(routeFor(user(["manager"]), { view: "operator" })).toEqual({ view: "home" })
    expect(routeFor(user([]), undefined)).toBeUndefined()
  })
  it("names the browser tab after the page", () => {
    expect(titleOf({ view: "jobs" })).toBe("Jobs · Agent platform")
    expect(titleOf({ view: "operator", run: "run-1" })).toBe("Run run-1 · Agent platform")
    expect(titleOf({ view: "chat", run: "run-1" })).toBe("Chat run-1 · Agent platform")
    expect(titleOf(undefined)).toBe("Agent platform")
  })
})
