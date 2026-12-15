import type { User } from "@agent-platform/control-api/types"
import { type ViewId, views, visibleViews } from "./nav"

/**
 * Where the console is, kept in the address after `#`: a reload stays on the page, Back and Forward move between
 * pages, and a run can be sent as a link. `run` is a run's page (under Runs, or beside its chat); `job` is the job a
 * chat is about to be started with.
 */
export interface Route {
  readonly view: ViewId
  readonly run?: string
  readonly job?: string
}

/** The words in the address for each page: stable, so links people keep still work. */
const PATHS: Record<ViewId, string> = {
  home: "home",
  approver: "approvals",
  operator: "runs",
  jobs: "jobs",
  chat: "chat",
  agents: "agents",
  catalog: "catalog",
  integrations: "apis",
  keys: "keys",
  admin: "settings"
}
const BY_PATH = new Map(Object.entries(PATHS).map(([view, path]) => [path, view as ViewId]))

const decoded = (part: string | undefined) => {
  if (part === undefined || part === "") return undefined
  try {
    return decodeURIComponent(part)
  } catch {
    return undefined
  }
}

/** Reads an address such as `#/runs/run-1` or `#/chat?job=travel-chat`; anything else is no route. */
export function parseRoute(hash: string): Route | undefined {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?", 2)
  const [first, second, ...rest] = path.split("/")
  const view = first === undefined ? undefined : BY_PATH.get(first)
  if (!view || rest.length > 0) return undefined
  const id = decoded(second)
  if (second !== undefined && second !== "" && id === undefined) return undefined
  // Only Runs and Chat have pages of their own.
  if (id !== undefined && view !== "operator" && view !== "chat") return undefined
  const job = view === "chat" && id === undefined
    ? decoded(new URLSearchParams(query).get("job") ?? undefined)
    : undefined
  return { view, ...(id === undefined ? {} : { run: id }), ...(job === undefined ? {} : { job }) }
}

/** The address of a route, for links and for moving there. */
export function formatRoute(route: Route): string {
  const base = `#/${PATHS[route.view]}`
  if (route.run !== undefined) return `${base}/${encodeURIComponent(route.run)}`
  if (route.job !== undefined) return `${base}?${new URLSearchParams({ job: route.job })}`
  return base
}

/** A run's page: under Runs, which anyone who may read the run can open, even without the Runs tab. */
export const runHref = (run: string) => formatRoute({ view: "operator", run })

/**
 * The route to show this person. A page whose tab they do not have is replaced by their first page, except a run's
 * page: the API decides who may read a run, and a manager opens test runs without having the Runs tab.
 */
export function routeFor(user: User, route: Route | undefined): Route | undefined {
  const tabs = visibleViews(user)
  const first = tabs[0]
  if (!route) return first && { view: first.id }
  if (route.view === "operator" && route.run !== undefined) return route
  if (tabs.some((t) => t.id === route.view)) return route
  return first && { view: first.id }
}

/** The browser tab's title for a route. */
export function titleOf(route: Route | undefined): string {
  const view = route && views.find((v) => v.id === route.view)
  if (!route || !view) return "Agent platform"
  const page = route.run !== undefined ? `${route.view === "chat" ? "Chat" : "Run"} ${route.run}` : view.label
  return `${page} · Agent platform`
}

/** Moves to a route, as a link would: it becomes a step in the browser's history. */
export function go(route: Route) {
  location.hash = formatRoute(route)
}

/** Opens a run: beside its chat when it talks with a person, otherwise on its page under Runs. */
export const openRun = (run: string, chat = false) => go(chat ? { view: "chat", run } : { view: "operator", run })
