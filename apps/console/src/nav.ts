import type { Role, User } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AppRoute } from "./routes"

/** The console's pages, by the tag of their route. */
export type PageId =
  | "Home"
  | "Approvals"
  | "Runs"
  | "Chat"
  | "Dashboard"
  | "Packs"
  | "Apis"
  | "Catalog"
  | "Peers"
  | "Agents"
  | "Skills"
  | "Jobs"
  | "Keys"
  | "Settings"
  | "Installation"

/**
 * The menu's sections, in their order: the work that comes in, how it goes, the systems that agents reach, the agents and
 * their jobs, and what governs the tenant. Each folds by itself.
 */
export const NavGroup = Schema.Literals(["work", "overview", "connect", "build", "govern"])
export type NavGroup = typeof NavGroup.Type
export const groupTitle: Readonly<Record<NavGroup, string>> = {
  work: "Work",
  overview: "Overview",
  connect: "Connect",
  build: "Build",
  govern: "Govern"
}

export interface Page {
  readonly id: PageId
  readonly label: string
  readonly group: NavGroup
  readonly roles: ReadonlyArray<Role>
  /** Also, or only, for those who run the platform, which is no role in a tenant. */
  readonly installation?: boolean
}

/** In the order of the menu: the first that a person has is where they start. */
export const pages: ReadonlyArray<Page> = [
  { id: "Home", label: "Start", group: "work", roles: ["tenant_admin", "manager"] },
  { id: "Approvals", label: "Approvals", group: "work", roles: ["approver"] },
  { id: "Runs", label: "Runs", group: "work", roles: ["operator", "approver", "tenant_admin"] },
  { id: "Chat", label: "Chat", group: "work", roles: ["operator", "tenant_admin", "manager", "approver"] },
  {
    id: "Dashboard",
    label: "Dashboard",
    group: "overview",
    roles: ["operator", "tenant_admin", "manager", "approver"]
  },
  { id: "Installation", label: "Installation", group: "overview", roles: [], installation: true },
  { id: "Apis", label: "APIs", group: "connect", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Catalog", label: "Catalog", group: "connect", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Peers", label: "Remote agents", group: "connect", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Packs", label: "Packs", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Agents", label: "Agents", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Skills", label: "Skills", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "Jobs", label: "Jobs", group: "build", roles: ["operator", "tenant_admin", "manager", "approver"] },
  { id: "Keys", label: "Keys", group: "govern", roles: ["tenant_admin", "manager"] },
  { id: "Settings", label: "Tenant settings", group: "govern", roles: ["tenant_admin"] }
]

/** Which pages a user sees. The API still authorizes every call with Cedar; this only shapes the menu. */
export const visiblePages = (user: User): ReadonlyArray<Page> =>
  pages.filter((p) =>
    p.roles.some((r) => user.roles.includes(r)) || (p.installation === true && user.installation === true)
  )

/** Whether this person has the page, so a link to it is shown only to someone it leads to. */
export const canOpen = (user: User, id: PageId): boolean => visiblePages(user).some((p) => p.id === id)

/** A page's address. */
export const pageHref = (id: PageId): string => AppRoute[id].href()

/**
 * The page to show this person for a route. A page they do not have is replaced by their first page, except a run's
 * page: the API decides who may read a run, and a manager opens test runs without having the Runs page. `undefined`:
 * they have no page at all.
 */
export const pageFor = (user: User, route: AppRoute): AppRoute | undefined => {
  const visible = visiblePages(user)
  const first = visible[0]
  const fallback = first === undefined ? undefined : AppRoute[first.id]()
  if (route._tag === "Run") return route
  const page: PageId | undefined = route._tag === "ChatRun"
    ? "Chat"
    : route._tag === "Root" || route._tag === "NotFound"
    ? undefined
    : route._tag
  return page !== undefined && visible.some((p) => p.id === page) ? route : fallback
}

/** The menu entry a route belongs to. */
export const pageOf = (route: AppRoute): PageId | undefined =>
  route._tag === "Run" ? "Runs" : route._tag === "ChatRun" ? "Chat" : route._tag === "Root" || route._tag === "NotFound"
    ? undefined
    : route._tag

/** The browser tab's title for a route. */
export const titleOf = (route: AppRoute | undefined): string => {
  if (route === undefined) return "Agent platform"
  if (route._tag === "Run") return `Run ${route.params.id} · Agent platform`
  if (route._tag === "ChatRun") return `Chat ${route.params.id} · Agent platform`
  const id = pageOf(route)
  const page = pages.find((p) => p.id === id)
  return page === undefined ? "Agent platform" : `${page.label} · Agent platform`
}
