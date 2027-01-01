import type { User } from "@agent-platform/contracts"
import { type PageId, pageOf } from "./nav"
import type { AppRoute } from "./routes"

// The user manual (apps/manual) is a site of its own beside the console, at the same address under /manual/. Its chapters
// are the sections of docs/user-guide.md, and each page of the console leads to the one that is about it (guide.test.ts).

export const SIGNING_IN = "signing-in-and-what-your-role-shows-you"
const BUILDING = "building-one-yourself"
const RUNNING = "running-a-job-or-chatting"
const DASHBOARD = "seeing-how-it-goes-the-dashboard"

/** What a page is about, for this person: a list of jobs is to be admitted, to be made or to be started. */
export const CHAPTERS: Readonly<Record<PageId, (user: User) => string>> = {
  Home: () => "", // the manual's own first page, which says where each role begins
  Approvals: () => "approving",
  Runs: () => "reading-a-run",
  Chat: () => RUNNING,
  Dashboard: () => DASHBOARD,
  Installation: () => DASHBOARD,
  Packs: () => "your-first-agent-from-a-ready-made-pack",
  Apis: () => BUILDING,
  Catalog: () => BUILDING,
  Peers: () => BUILDING,
  Agents: () => BUILDING,
  Skills: () => BUILDING,
  Jobs: ({ roles }) =>
    roles.includes("manager") ? "admitting-a-job" : roles.includes("tenant_admin") ? BUILDING : RUNNING,
  Keys: () => "keys",
  Settings: () => "limits"
}

/** The address of a chapter. */
export const manualHref = (chapter: string) => `/manual/${chapter}`

/** Where the manual says how this page is used. */
export const chapterOf = (user: User, route: AppRoute | undefined) => {
  const page = route && pageOf(route)
  return manualHref(page === undefined ? "" : CHAPTERS[page](user))
}
