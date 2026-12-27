import { type Dashboard, DashboardPeriodSchema, UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetDashboard, GetDashboardNow } from "../api/queries"
import { canOpen } from "../nav"
import { AppRoute } from "../routes"
import { aria, Cell, EmptyState, failureText, Loading, PageHeader, Problem } from "../ui"
import { outcomesText, runsOf } from "./dashboard"
import { charts, counting, now, tallies, times, totals } from "./dashboardParts"

const DashboardMessage = UiSchema.TaggedEnum({ ShowedAll: {} })
type H = Html.H<typeof DashboardMessage.Type>

/** What the page is asked for, all of it in its address: a link to it shows the same to the next person. */
export const AskedSchema = Schema.Struct({
  period: Schema.optional(DashboardPeriodSchema),
  job: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  /** Trials and tests too. */
  trials: Schema.optional(Schema.Literal("yes"))
})
type Asked = typeof AskedSchema.Type
/** The address of the page with something of it changed; `undefined` takes a part away. */
const hrefOf = (asked: Asked, change: { readonly [K in keyof Asked]: Asked[K] | undefined }) => {
  const { agent, job, period, trials } = { ...asked, ...change }
  return AppRoute.Dashboard.href({
    search: {
      ...(period === undefined ? {} : { period }),
      ...(job === undefined ? {} : { job }),
      ...(agent === undefined ? {} : { agent }),
      ...(trials === undefined ? {} : { trials })
    }
  })
}

/** By job, or by agent: its name narrows the page to it, its runs lead to them. */
const table = (
  h: H,
  of: "job" | "agent",
  rows: Dashboard["jobs"],
  asked: Asked,
  options: { readonly runs: boolean; readonly all: boolean }
) =>
  h.section.key(of).children(
    h.h2(of === "job" ? "By job" : "By agent"),
    of === "agent" && h.p.class("muted").children("An agent of a team counts here for each time it was given a task."),
    tallies(h, {
      name: of === "job" ? "Job" : "Agent",
      rows,
      all: options.all,
      showAll: DashboardMessage.ShowedAll(),
      called: (id) =>
        id === ""
          ? h.span.class("muted").children("no job")
          : asked[of] === id
          ? id
          : h.a.attr("href", hrefOf(asked, { [of]: id })).children(id),
      runs: (id, runs) =>
        options.runs && id !== ""
          ? h.a.attrs({
            href: AppRoute.Runs.href({ search: { find: id } }),
            "aria-label": `${runs}: open the newest runs of ${id}`
          }).children(runs)
          : runs
    })
  )

const models = (h: H, d: Dashboard) =>
  h.section.key("models").children(
    h.h2("By model"),
    h.table.class("stack", "numbers").children(
      h.thead(h.tr(
        ["Model", "Calls", "Tokens read", "Tokens written"].map((c) => h.th.key(c).attr("scope", "col").children(c))
      )),
      h.tbody(d.models.map((m) =>
        h.tr.key(`${m.provider}/${m.model}`).children(
          Cell(h, "Model").children(m.model, m.provider !== "" && h.span.class("muted").children(` ${m.provider}`)),
          Cell(h, "Calls").children(m.calls.toLocaleString()),
          Cell(h, "Tokens read").children(m.inputTokens.toLocaleString()),
          Cell(h, "Tokens written").children(m.outputTokens.toLocaleString())
        )
      ))
    )
  )

/** What a tenant's agents are doing, and what their runs came to over a time. Numbers only: nothing of any run. */
export const DashboardPage = Html.component({
  name: "DashboardPage",
  props: Schema.Struct({ user: UserSchema, asked: AskedSchema }),
  /** Whether every job and agent is listed, not only the busiest. */
  model: Schema.Struct({ all: Schema.Boolean }),
  message: DashboardMessage,
  queries: {
    now: { query: GetDashboardNow, args: () => ({}) },
    // While another period loads the page keeps the one it shows.
    past: { query: GetDashboard, args: ({ props }) => ({ ...props.asked, period: props.asked.period ?? "24h" }) }
  }
}).make({
  init: () => ({ all: false }),
  update: { ShowedAll: ($) => $.evolve({ all: true }) },
  view: (h, model) => {
    const { asked, user } = h.props
    const period = asked.period ?? "24h"
    const only = asked.job ?? asked.agent
    return h.section(
      PageHeader(
        h,
        "Dashboard",
        "How much your agents work, how it ends, how long it takes and what it uses. What a run did is on its own page."
      ),
      h.h2("Now"),
      AsyncResult.match(h.queries.now, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value }) => now(h, value, canOpen(user, "Approvals"))
      }),
      h.h2("Over time"),
      times(h, { period, trials: asked.trials === "yes", href: (change) => hrefOf(asked, change) }),
      only !== undefined && h.p.key("only").class("notice").children(
        asked.job !== undefined && [
          "Only the job ",
          h.strong(asked.job === "" ? "none" : asked.job),
          ". ",
          h.a.attr("href", hrefOf(asked, { job: undefined })).children("Show every job"),
          " "
        ],
        asked.agent !== undefined && [
          "Only the agent ",
          h.strong(asked.agent),
          ". ",
          h.a.attr("href", hrefOf(asked, { agent: undefined })).children("Show every agent")
        ]
      ),
      AsyncResult.match(h.queries.past, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: d, waiting }) =>
          h.div.class("dashboard", waiting && "waiting").attr("aria-busy", aria(waiting)).children(
            counting(h, d),
            runsOf(d.total.ends) === 0 && d.total.approvals.asked === 0 && d.agents.length === 0
              ? EmptyState(
                h,
                "Nothing ran in this time.",
                asked.trials === "yes" ? undefined : "Trials and tests are left out unless you ask for them."
              )
              : [
                totals(h, d),
                h.p.key("outcomes").class("muted").children(`${outcomesText(d.total.ends)}.`),
                charts(h, d),
                d.jobs.length > 0 && table(h, "job", d.jobs, asked, { runs: canOpen(user, "Runs"), all: model.all }),
                table(h, "agent", d.agents, asked, { runs: canOpen(user, "Runs"), all: model.all }),
                d.models.length > 0 && models(h, d)
              ]
          )
      })
    )
  }
})
