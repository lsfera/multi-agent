import type { Role } from "@agent-platform/contracts"
import { TenantIdSchema } from "@agent-platform/contracts"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { NavGroup, pageFor, pages, titleOf, visiblePages } from "./nav"
import { AppRoute, runHref } from "./routes"

const user = (roles: Array<Role>, more = {}) => ({
  id: "u",
  tenant: TenantIdSchema.make("t"),
  roles,
  displayName: "U",
  ...more
})
const ids = (roles: Array<Role>) => visiblePages(user(roles)).map((p) => p.id)
const parse = (hash: string) => Option.getOrUndefined(AppRoute.parse(hash))

describe("visiblePages", () => {
  it("has the installation's page for those who run the platform, beside what their roles give, and for no role", () => {
    const of = (roles: Array<Role>, installation?: boolean) =>
      visiblePages(user(roles, { installation })).map((p) => p.id)
    expect(of([], true)).toEqual(["Installation"])
    expect(of(["approver"], true)).toEqual(["Approvals", "Runs", "Chat", "Dashboard", "Installation", "Jobs"])
    for (const flag of [undefined, false]) {
      expect(of(["approver", "operator", "manager", "tenant_admin"], flag)).not.toContain("Installation")
    }
    const installation = AppRoute.Installation({ search: {} })
    expect(pageFor(user([], { installation: true }), AppRoute.Root())).toEqual(installation)
    expect(pageFor(user(["tenant_admin"]), installation)).toEqual(AppRoute.Home())
  })
  it("shows each role its pages, the work that comes in first", () => {
    expect(ids(["approver"])).toEqual(["Approvals", "Runs", "Chat", "Dashboard", "Jobs"])
    expect(ids(["operator"])).toEqual([
      "Runs",
      "Chat",
      "Dashboard",
      "Apis",
      "Catalog",
      "Peers",
      "Packs",
      "Agents",
      "Skills",
      "Jobs"
    ])
    expect(ids(["tenant_admin"])).toEqual([
      "Home",
      "Runs",
      "Chat",
      "Dashboard",
      "Apis",
      "Catalog",
      "Peers",
      "Packs",
      "Agents",
      "Skills",
      "Jobs",
      "Keys",
      "Settings"
    ])
    expect(ids(["manager"])).toEqual([
      "Home",
      "Chat",
      "Dashboard",
      "Apis",
      "Catalog",
      "Peers",
      "Packs",
      "Agents",
      "Skills",
      "Jobs",
      "Keys"
    ])
  })
  it("lists the pages in the order of the menu's sections, so the first in the list is the first in the menu", () => {
    const order = pages.map((p) => NavGroup.literals.indexOf(p.group))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(new Set(order).size).toBe(NavGroup.literals.length) // no section without a page
  })
  it("combines the pages of several roles", () => {
    expect(ids(["approver", "operator"])).toEqual([
      "Approvals",
      "Runs",
      "Chat",
      "Dashboard",
      "Apis",
      "Catalog",
      "Peers",
      "Packs",
      "Agents",
      "Skills",
      "Jobs"
    ])
  })
  it("has the remote agents beside the catalog, for whoever has that, and not for an approver", () => {
    const remote = visiblePages(user(["tenant_admin"])).find((p) => p.id === "Peers")
    expect(remote).toMatchObject({ label: "Remote agents", group: "connect" })
    expect(remote?.roles).toEqual(pages.find((p) => p.id === "Catalog")?.roles)
    expect(ids(["approver"])).not.toContain("Peers")
    expect(AppRoute.Peers.href()).toBe("/remote-agents")
    expect(parse("/remote-agents")).toEqual(AppRoute.Peers())
    expect(titleOf(AppRoute.Peers())).toBe("Remote agents · Agent platform")
    expect(pageFor(user(["operator"]), AppRoute.Peers())).toEqual(AppRoute.Peers())
    expect(pageFor(user(["approver"]), AppRoute.Peers())).toEqual(AppRoute.Approvals())
  })
  it("shows nothing without roles", () => {
    expect(visiblePages(user([]))).toEqual([])
  })
})

describe("addresses", () => {
  it("prints and reads every page's address", () => {
    expect(AppRoute.Runs.href()).toBe("/runs")
    expect(AppRoute.Dashboard.href()).toBe("/dashboard")
    expect(parse("/dashboard?period=7d&agent=clerk&trials=yes"))
      .toEqual(AppRoute.Dashboard({ search: { period: "7d", agent: "clerk", trials: "yes" } }))
    expect(runHref("run-1")).toBe("/runs/run-1")
    expect(runHref("run-1", true)).toBe("/chat/run-1")
    expect(AppRoute.Chat.href({ search: { job: "travel-chat" } })).toBe("/chat?job=travel-chat")
    expect(parse("/runs/run-1")).toEqual(AppRoute.Run({ params: { id: "run-1" } }))
    expect(parse("/settings")).toEqual(AppRoute.Settings())
    expect(parse("/chat?job=travel-chat")).toEqual(AppRoute.Chat({ search: { job: "travel-chat" } }))
  })
  it("keeps an id with any character in one piece", () => {
    const href = runHref("run 1/x")
    expect(href).toBe("/runs/run%201%2Fx")
    expect(parse(href)).toEqual(AppRoute.Run({ params: { id: "run 1/x" } }))
  })
  it("reads what is not a page as not found, so it is never mistaken for one", () => {
    for (const path of ["/nowhere", "/jobs/x", "/runs/a/b", "/admin"]) expect(parse(path)?._tag).toBe("NotFound")
  })
})

describe("pageFor", () => {
  it("sends a person to their first page when the address is not theirs", () => {
    expect(pageFor(user(["operator"]), AppRoute.Root())).toEqual(AppRoute.Runs())
    expect(pageFor(user(["operator"]), AppRoute.Settings())).toEqual(AppRoute.Runs())
    expect(pageFor(user(["operator"]), AppRoute.NotFound({ params: { "*": "nowhere" } }))).toEqual(AppRoute.Runs())
    expect(pageFor(user(["tenant_admin"]), AppRoute.Settings())).toEqual(AppRoute.Settings())
    expect(pageFor(user([]), AppRoute.Root())).toBeUndefined()
  })
  it("opens a run's page for whoever may read the run, which the API decides", () => {
    // A manager opens test runs without having the Runs page.
    const run = AppRoute.Run({ params: { id: "r" } })
    expect(pageFor(user(["manager"]), run)).toEqual(run)
    expect(pageFor(user(["manager"]), AppRoute.Runs())).toEqual(AppRoute.Home())
  })
  it("opens a chat only for whoever has Chat", () => {
    const chat = AppRoute.ChatRun({ params: { id: "r" } })
    expect(pageFor(user(["operator"]), chat)).toEqual(chat)
  })
})

describe("titleOf", () => {
  it("names the browser tab after the page", () => {
    expect(titleOf(AppRoute.Jobs())).toBe("Jobs · Agent platform")
    expect(titleOf(AppRoute.Settings())).toBe("Tenant settings · Agent platform")
    expect(titleOf(AppRoute.Run({ params: { id: "run-1" } }))).toBe("Run run-1 · Agent platform")
    expect(titleOf(AppRoute.ChatRun({ params: { id: "run-1" } }))).toBe("Chat run-1 · Agent platform")
    expect(titleOf(undefined)).toBe("Agent platform")
  })
})
