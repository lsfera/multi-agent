import type { Run } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetRuns } from "../api/queries"
import { runHref } from "../routes"
import { aria, Badge, EmptyState, failureText, Loading, PageHeader, Problem, when } from "../ui"

/** The lists a person usually looks for: what is going on, what waits for someone, what went wrong. */
const FilterSchema = Schema.Literals(["all", "active", "waiting", "failed", "trials"])
type Filter = typeof FilterSchema.Type
const FILTERS: Record<Filter, { readonly label: string; readonly keep: (run: Run) => boolean }> = {
  all: { label: "All", keep: () => true },
  active: { label: "Under way", keep: (r) => r.status === "running" || r.status === "waiting_approval" },
  waiting: { label: "Waiting for approval", keep: (r) => r.status === "waiting_approval" },
  failed: { label: "Failed or stopped", keep: (r) => r.status === "failed" || r.status === "cancelled" },
  trials: { label: "Trials and tests", keep: (r) => r.trial === true }
}
const ORDER: ReadonlyArray<Filter> = ["all", "active", "waiting", "failed", "trials"]

const RunsPageMessage = UiSchema.TaggedEnum({
  ChoseFilter: { filter: FilterSchema },
  UpdatedSearch: { search: Schema.String },
  ShowedOlder: {}
})

/** The runs asked for first, how many more each time, and the most the page holds (the API's own limit). */
export const FIRST_RUNS = 100
export const MORE_RUNS = 100
export const MOST_RUNS = 1000

/** Newest first, each lead followed by its members in the order they started. A member whose lead is not shown stands alone. */
export const nested = (runs: ReadonlyArray<Run>): ReadonlyArray<{ readonly run: Run; readonly member: boolean }> => {
  const shown = new Set(runs.map((r) => r.id as string))
  const under = (r: Run) => r.parent !== undefined && shown.has(r.parent)
  const at = (r: Run) => Date.parse(r.startedAt)
  return runs.filter((r) => !under(r)).sort((a, b) => at(b) - at(a)).flatMap((lead) => [
    { run: lead, member: false },
    ...runs.filter((r) => r.parent === lead.id).sort((a, b) => at(a) - at(b)).map((run) => ({ run, member: true }))
  ])
}

/** Every run this person may read, newest first. */
export const RunsPage = Html.component({
  name: "RunsPage",
  model: Schema.Struct({ filter: FilterSchema, search: Schema.String, limit: Schema.Number }),
  message: RunsPageMessage,
  queries: { runs: { query: GetRuns, args: ({ model }) => ({ limit: model.limit }) } }
}).make({
  init: () => ({ filter: "all" as const, search: "", limit: FIRST_RUNS }),
  update: {
    ChoseFilter: ($, { filter }) => $.evolve({ filter }),
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    ShowedOlder: ($) => $.evolve({ limit: Math.min($.model.limit + MORE_RUNS, MOST_RUNS) })
  },
  view: (h, model) =>
    h.section(
      PageHeader(h, "Runs"),
      AsyncResult.match(h.queries.runs, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: runs }) => {
          if (runs.length === 0) {
            return EmptyState(
              h,
              "No runs yet.",
              "A run appears here when someone starts a job, a schedule or a webhook starts one, or an agent is tried."
            )
          }
          const words = model.search.trim().toLowerCase()
          const newest = nested(
            runs
              .filter(FILTERS[model.filter].keep)
              .filter((r) =>
                words === "" || [r.id, r.agentId, r.requester].some((x) => x.toLowerCase().includes(words))
              )
          )
          return [
            h.div.class("row", "wrapping", "filters").children(
              h.div.class("row", "wrapping").attrs({ role: "group", "aria-label": "Show" }).children(
                ORDER.map((f) =>
                  h.button.key(f)
                    .class("tab", f === model.filter && "active")
                    .attr("aria-pressed", aria(f === model.filter))
                    .on("click", RunsPageMessage.ChoseFilter({ filter: f }))
                    .children(
                      `${FILTERS[f].label} `,
                      h.span.class("muted").children(String(runs.filter(FILTERS[f].keep).length))
                    )
                )
              ),
              h.input
                .attrs({ type: "search", "aria-label": "Find a run", placeholder: "Find by run, agent or person" })
                .value(model.search)
                .on("input", ({ value }) => RunsPageMessage.UpdatedSearch({ search: value }))
            ),
            // Nothing says how many there are: a full page may be all of them, or only the newest.
            runs.length >= model.limit && h.div.key("older").class("row", "wrapping").children(
              h.span.class("muted").children(`The newest ${runs.length} runs are listed.`),
              model.limit < MOST_RUNS
                ? h.button.class("button").on("click", RunsPageMessage.ShowedOlder()).children("Show older runs")
                : h.span.class("muted").children("Older ones open from their address (#/runs/<id>).")
            ),
            newest.length === 0
              ? h.p.class("muted").children(`No run matches. Choose "All" or clear the search.`)
              : h.table.class("clickable").children(
                h.thead(h.tr(
                  ["Run", "Agent", "Requested by", "Status", "Started"].map((c) => h.th.key(c).children(c))
                )),
                h.tbody(newest.map(({ member, run: r }) =>
                  h.tr.key(r.id).class(member && "member").children(
                    // The run's link covers its row, so the whole row opens it.
                    h.td(
                      member && h.span.class("muted").attr("aria-label", "member of the run above").children("↳ "),
                      h.a.class("row-link").attr("href", runHref(r.id)).children(r.id),
                      r.trial === true && [" ", Badge(h, r.summary.test === undefined ? "trial" : "test")]
                    ),
                    h.td(r.agentId),
                    h.td(r.requester),
                    h.td(Badge(h, r.status)),
                    h.td(when(h, r.startedAt))
                  )
                ))
              )
          ]
        }
      })
    )
})
