import { type Dashboard, type DashboardNow, DashboardPeriodSchema, UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetDashboard, GetDashboardNow } from "../api/queries"
import { Chart } from "../chart"
import { canOpen, pageHref } from "../nav"
import { AppRoute } from "../routes"
import { shortNumber, tookText } from "../scale"
import { aria, Cell, EmptyState, failureText, Loading, PageHeader, Problem, when } from "../ui"
import { count } from "../words"
import {
  approvalSeries,
  endSeries,
  endsOf,
  outcomesText,
  PERIODS,
  runsOf,
  slotNames,
  successOf,
  timeSeries,
  tokenSeries
} from "./dashboard"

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

/** How many jobs, and agents, are listed before all are asked for. */
const LISTED = 20

/** A number with its name above it and, below it, what else there is to say of it. */
const Tile = <R = never>(h: H, label: string, value: string, ...more: View.Children<typeof DashboardMessage.Type, R>) =>
  h.div.key(label).class("stat").children(
    h.span.class("muted").children(label),
    h.strong(value),
    h.span.class("muted").children(...more)
  )

const now = (h: H, n: DashboardNow, approvals: boolean) =>
  h.div.class("stats").children(
    Tile(
      h,
      "At work",
      n.atWork.toLocaleString(),
      n.limit === undefined ? undefined : `of ${n.limit.toLocaleString()} at once`
    ),
    Tile(
      h,
      "Waiting for their turn",
      n.queued.toLocaleString(),
      n.queuedSince !== undefined && h.span.children("the first asked ", when(h, n.queuedSince))
    ),
    Tile(
      h,
      "Waiting for approval",
      n.waitingApproval.toLocaleString(),
      n.approvalSince !== undefined && h.span.key("since").children("the oldest asked ", when(h, n.approvalSince), " "),
      n.waitingApproval > 0 && approvals &&
        h.a.key("open").attr("href", pageHref("Approvals")).children("Open approvals")
    ),
    Tile(h, "Waiting for an answer", n.waitingInput.toLocaleString())
  )

const totals = (h: H, { total }: Dashboard) => {
  const { open, succeeded, ...ended } = endsOf(total.ends)
  const success = successOf(total.ends)
  const { approvals } = total
  return h.div.class("stats").children(
    Tile(h, "Runs", shortNumber(runsOf(total.ends)), open === 0 ? undefined : `${open.toLocaleString()} not ended`),
    Tile(
      h,
      "Succeeded",
      success === undefined ? "–" : `${success}%`,
      success === undefined ? undefined : `of ${(succeeded + ended.stopped + ended.wrong).toLocaleString()} that ended`
    ),
    Tile(
      h,
      "Half done within",
      total.seconds === undefined ? "–" : tookText(total.seconds.median),
      total.seconds === undefined ? undefined : `95 of 100 within ${tookText(total.seconds.p95)}`
    ),
    Tile(
      h,
      "Tokens",
      shortNumber(total.inputTokens + total.outputTokens),
      `${shortNumber(total.inputTokens)} read, ${shortNumber(total.outputTokens)} written`
    ),
    Tile(
      h,
      "Approvals asked for",
      shortNumber(approvals.asked),
      approvals.seconds === undefined ? undefined : `half answered within ${tookText(approvals.seconds)}`
    )
  )
}

const STEP = { hour: "Hour", day: "Day", month: "Month" } as const

const charts = (h: H, d: Dashboard) => {
  const slots = slotNames(d)
  const step = STEP[d.step]
  return h.div.class("charts").children(
    Chart(h, {
      key: "ends",
      props: {
        title: "How runs ended",
        about:
          "Stopped: a person refused, did not answer or cancelled it, or a trial came to its first change. Went wrong: somebody should look.",
        form: "columns",
        of: "count",
        step,
        slots,
        series: endSeries(d)
      }
    }),
    Chart(h, {
      key: "times",
      props: {
        title: "How long they took",
        about: "From start to end, with what a run waited for its turn, for a person or for another system.",
        form: "lines",
        of: "time",
        step,
        slots,
        series: timeSeries(d)
      }
    }),
    Chart(h, {
      key: "tokens",
      props: {
        title: "Tokens the models used",
        about: "Of runs that ended. What a run used is counted within a minute of its end.",
        form: "columns",
        of: "count",
        step,
        slots,
        series: tokenSeries(d)
      }
    }),
    Chart(h, {
      key: "approvals",
      props: {
        title: "Approvals asked for",
        about: "By when the agent asked. Nobody answered: its run ended before a person decided.",
        form: "columns",
        of: "count",
        step,
        slots,
        series: approvalSeries(d)
      }
    })
  )
}

/** One line for each job, or agent: its name narrows the page to it, its runs lead to them. */
const table = (
  h: H,
  of: "job" | "agent",
  rows: Dashboard["jobs"],
  asked: Asked,
  options: { readonly runs: boolean; readonly all: boolean }
) => {
  const name = of === "job" ? "Job" : "Agent"
  return h.section.key(of).children(
    h.h2(of === "job" ? "By job" : "By agent"),
    of === "agent" && h.p.class("muted").children("An agent of a team counts here for each time it was given a task."),
    h.table.class("stack", "numbers").children(
      h.thead(h.tr(
        [name, "Runs", "Succeeded", "Went wrong", "Half done within", "Tokens"].map((c) =>
          h.th.key(c).attr("scope", "col").children(c)
        )
      )),
      h.tbody((options.all ? rows : rows.slice(0, LISTED)).map((r) => {
        const success = successOf(r.ends)
        const runs = runsOf(r.ends).toLocaleString()
        return h.tr.key(r.id).children(
          Cell(h, name).children(
            r.id === ""
              ? h.span.class("muted").children("no job")
              : asked[of] === r.id
              ? r.id
              : h.a.attr("href", hrefOf(asked, { [of]: r.id })).children(r.id)
          ),
          Cell(h, "Runs").children(
            options.runs && r.id !== ""
              ? h.a.attrs({
                href: AppRoute.Runs.href({ search: { find: r.id } }),
                "aria-label": `${runs}: open the newest runs of ${r.id}`
              }).children(runs)
              : runs
          ),
          Cell(h, "Succeeded").children(success === undefined ? "–" : `${success}%`),
          Cell(h, "Went wrong").children(endsOf(r.ends).wrong.toLocaleString()),
          Cell(h, "Half done within").children(r.seconds === undefined ? "–" : tookText(r.seconds.median)),
          Cell(h, "Tokens").children((r.inputTokens + r.outputTokens).toLocaleString())
        )
      }))
    ),
    !options.all && rows.length > LISTED && h.p.key("more").children(
      h.button.attr("type", "button").on("click", DashboardMessage.ShowedAll())
        .children(`Show all ${count(rows.length, of)}`)
    )
  )
}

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
      h.div.class("row", "wrapping", "filters").children(
        h.div.class("row", "wrapping").attrs({ role: "group", "aria-label": "The last" }).children(
          PERIODS.map((p) =>
            h.a.key(p.id).class("tab", p.id === period && "active")
              .attrs({
                href: hrefOf(asked, { period: p.id }),
                "aria-current": p.id === period ? "true" : undefined
              })
              .children(p.label)
          )
        ),
        h.a.class("tab", asked.trials === "yes" && "active")
          .attrs({
            href: hrefOf(asked, { trials: asked.trials === "yes" ? undefined : "yes" }),
            "aria-current": aria(asked.trials === "yes")
          })
          .children("Trials and tests too")
      ),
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
            d.completeFrom !== undefined && h.p.key("counting").class("notice").children(
              "Runs of the past are still being added up, the newest first. The times and tokens of those that started before ",
              h.strong(new Date(d.completeFrom).toLocaleString()),
              " may be missing until then."
            ),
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
