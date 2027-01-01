import { DashboardPeriodSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { Command, Route, Router } from "effect/ui"

/**
 * Where the console is, kept in the address after `#`: a reload stays on the page, Back and Forward move between
 * pages, and a run can be sent as a link. The words are stable, so links people keep still work. Links are printed
 * from these routes, never written by hand.
 */
export const AppRoute = Route.union({
  /** No page asked for: the person's first page is shown. */
  Root: Route.make("/"),
  Home: Route.make("/home"),
  Approvals: Route.make("/approvals"),
  /** `find`: as on Agents and Jobs below. */
  Runs: Route.make("/runs", { search: { find: Schema.optional(Schema.String) } }),
  /** All that the page shows is in its address: how far back, one job or agent only, trials and tests too. */
  Dashboard: Route.make("/dashboard", {
    search: {
      period: Schema.optional(DashboardPeriodSchema),
      job: Schema.optional(Schema.String),
      agent: Schema.optional(Schema.String),
      trials: Schema.optional(Schema.Literal("yes"))
    }
  }),
  /** The same of every tenant together, for those who run the platform. */
  Installation: Route.make("/installation", {
    search: { period: Schema.optional(DashboardPeriodSchema), trials: Schema.optional(Schema.Literal("yes")) }
  }),
  /** A run's page, which anyone who may read the run can open, even without the Runs page. */
  Run: Route.make("/runs/:id", { params: { id: Schema.String } }),
  /** `job`: the job a chat is about to be started with. */
  Chat: Route.make("/chat", { search: { job: Schema.optional(Schema.String) } }),
  /** A run's chat, beside its record. */
  ChatRun: Route.make("/chat/:id", { params: { id: Schema.String } }),
  /** `find`: what the search box starts with, so a link can arrive at the list already narrowed. */
  Apis: Route.make("/apis", { search: { find: Schema.optional(Schema.String) } }),
  Packs: Route.make("/packs"),
  Catalog: Route.make("/catalog"),
  Peers: Route.make("/remote-agents"),
  Agents: Route.make("/agents", { search: { find: Schema.optional(Schema.String) } }),
  Skills: Route.make("/skills"),
  Jobs: Route.make("/jobs", { search: { find: Schema.optional(Schema.String) } }),
  Keys: Route.make("/keys"),
  Settings: Route.make("/settings"),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type

/** A run's address: beside its chat when it talks with a person, otherwise its page under Runs. */
export const runHref = (id: string, chat = false) =>
  chat ? AppRoute.ChatRun.href({ params: { id } }) : AppRoute.Run.href({ params: { id } })

/** The routes with `push`, for a page that moves on by itself, as to a run it has just started. */
export const AppNavigation = Router.navigable(AppRoute)

/** Opens a run's page: a history entry, so Back returns to the page that started it. */
export const openRun = (id: string, chat = false) =>
  (chat ? AppNavigation.ChatRun.push({ params: { id } }) : AppNavigation.Run.push({ params: { id } }))
    .pipe(Command.asNoop)
