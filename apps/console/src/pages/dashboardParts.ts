import type { DashboardNow, DashboardPeriod, Installation, Past } from "@agent-platform/contracts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Chart } from "../chart"
import { pageHref } from "../nav"
import { shortNumber, tookText } from "../scale"
import { aria, Cell, when } from "../ui"
import { count } from "../words"
import {
  approvalSeries,
  endSeries,
  endsOf,
  PERIODS,
  runsOf,
  slotNames,
  successOf,
  timeSeries,
  tokenSeries
} from "./dashboard"

// What a tenant's dashboard and the installation's both show.

/** How many lines a table has before all are asked for. */
export const LISTED = 20

/** A number with its name above it and, below it, what else there is to say of it. */
export const Tile = <M, R = never>(h: Html.H<M>, label: string, value: string, ...more: View.Children<M, R>) =>
  h.div.key(label).class("stat").children(
    h.span.class("muted").children(label),
    h.strong(value),
    h.span.class("muted").children(...more)
  )

/** What is going now. `approvals`: whether the reader has the page to answer them. */
export const now = <M, R = never>(h: Html.H<M>, n: DashboardNow, approvals: boolean, ...more: View.Children<M, R>) =>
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
      n.queuedSince !== undefined && h.span.children("the first asked ", when(h, n.queuedSince, "turn"))
    ),
    Tile(
      h,
      "Waiting for approval",
      n.waitingApproval.toLocaleString(),
      n.approvalSince !== undefined &&
        h.span.key("since").children("the oldest asked ", when(h, n.approvalSince, "approval"), " "),
      n.waitingApproval > 0 && approvals &&
        h.a.key("open").attr("href", pageHref("Approvals")).children("Open approvals")
    ),
    Tile(h, "Waiting for an answer", n.waitingInput.toLocaleString()),
    ...more
  )

export const totals = <M>(h: Html.H<M>, { total }: Past) => {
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

export const charts = <M>(h: Html.H<M>, d: Past) => {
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

/** How far back, and whether trials count: each a link, as what a page shows is in its address. */
export const times = <M>(
  h: Html.H<M>,
  of: {
    readonly period: DashboardPeriod
    readonly trials: boolean
    readonly href: (change: { readonly period: DashboardPeriod } | { readonly trials: "yes" | undefined }) => string
  }
) =>
  h.div.class("row", "wrapping", "filters").children(
    h.div.class("row", "wrapping").attrs({ role: "group", "aria-label": "The last" }).children(
      PERIODS.map((p) =>
        h.a.key(p.id).class("tab", p.id === of.period && "active")
          .attrs({ href: of.href({ period: p.id }), "aria-current": p.id === of.period ? "true" : undefined })
          .children(p.label)
      )
    ),
    h.a.class("tab", of.trials && "active")
      .attrs({ href: of.href({ trials: of.trials ? undefined : "yes" }), "aria-current": aria(of.trials) })
      .children("Trials and tests too")
  )

/** Said while the runs of before an upgrade are still being added up. */
export const counting = <M>(h: Html.H<M>, { completeFrom }: Past) =>
  completeFrom !== undefined && h.p.key("counting").class("notice").children(
    "Runs of the past are still being added up, the newest first. The times and tokens of those that started before ",
    h.strong(new Date(completeFrom).toLocaleString()),
    " may be missing until then."
  )

/** One line for each of what runs are counted by, the busiest first. */
export const tallies = <M, R = never, S = never>(
  h: Html.H<M>,
  of: {
    readonly name: string
    readonly rows: Installation["tenants"]
    /** Whether every line is shown, not only the first. */
    readonly all: boolean
    readonly showAll: M
    readonly called: (id: string) => View.Children<M, R>[number]
    /** The number of its runs, when it leads somewhere. */
    readonly runs?: (id: string, runs: string) => View.Children<M, S>[number]
  }
) => [
  h.table.key("table").class("stack", "numbers").children(
    h.thead(h.tr(
      [of.name, "Runs", "Succeeded", "Went wrong", "Half done within", "Tokens"].map((c) =>
        h.th.key(c).attr("scope", "col").children(c)
      )
    )),
    h.tbody((of.all ? of.rows : of.rows.slice(0, LISTED)).map((r) => {
      const success = successOf(r.ends)
      const runs = runsOf(r.ends).toLocaleString()
      return h.tr.key(r.id).children(
        Cell(h, of.name).children(of.called(r.id)),
        Cell(h, "Runs").children(of.runs?.(r.id, runs) ?? runs),
        Cell(h, "Succeeded").children(success === undefined ? "–" : `${success}%`),
        Cell(h, "Went wrong").children(endsOf(r.ends).wrong.toLocaleString()),
        Cell(h, "Half done within").children(r.seconds === undefined ? "–" : tookText(r.seconds.median)),
        Cell(h, "Tokens").children((r.inputTokens + r.outputTokens).toLocaleString())
      )
    }))
  ),
  !of.all && of.rows.length > LISTED && h.p.key("more").children(
    h.button.attr("type", "button").on("click", of.showAll)
      .children(`Show all ${count(of.rows.length, of.name.toLowerCase())}`)
  )
]
