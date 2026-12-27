import type { Run } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetRuns } from "../api/queries"
import { runHref } from "../routes"
import { isActive } from "../run/model"
import { aria, Badge, Cell, EmptyState, failureText, Loading, PageHeader, Problem, RunLink, when } from "../ui"
import { aboutRun, whyEnded } from "../words"

/** The lists a person usually looks for: what is going on, what waits for someone, what went wrong. */
const FilterSchema = Schema.Literals(["all", "active", "waiting", "failed", "trials"])
const waitsForSomeone = (r: Run) => r.status === "waiting_approval" || r.status === "waiting_input"
type Filter = typeof FilterSchema.Type
const FILTERS: Record<Filter, { readonly label: string; readonly keep: (run: Run) => boolean }> = {
  all: { label: "All", keep: () => true },
  active: { label: "Under way", keep: isActive },
  waiting: { label: "Waiting for a person", keep: waitsForSomeone },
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

/** Whether what was searched for may be a run's whole id: its page is worth offering when the list does not have it. */
export const looksLikeRunId = (text: string): boolean => /^(run|trial|test)-\S{3,}$/.test(text)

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
  props: Schema.Struct({ find: Schema.String }),
  model: Schema.Struct({ filter: FilterSchema, search: Schema.String, limit: Schema.Number }),
  message: RunsPageMessage,
  queries: { runs: { query: GetRuns, args: ({ model }) => ({ limit: model.limit }) } }
}).make({
  init: ($) => ({ filter: "all" as const, search: $.props.find, limit: FIRST_RUNS }),
  update: {
    ChoseFilter: ($, { filter }) => $.evolve({ filter }),
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    ShowedOlder: ($) => $.evolve({ limit: Math.min($.model.limit + MORE_RUNS, MOST_RUNS) })
  },
  view: (h, model) =>
    h.section(
      PageHeader(h, "Runs", "Each time an agent worked, newest first. Open one to see what it did, step by step."),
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
          const asked = model.search.trim()
          const words = asked.toLowerCase()
          const newest = nested(
            runs
              .filter(FILTERS[model.filter].keep)
              .filter((r) =>
                words === "" ||
                [r.id, r.agentId, r.requester, aboutRun(r)].some((x) => x.toLowerCase().includes(words))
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
                .attrs({
                  type: "search",
                  "aria-label": "Find a run",
                  placeholder: "Find by run, agent, person or subject"
                })
                .value(model.search)
                .on("input", ({ value }) => RunsPageMessage.UpdatedSearch({ search: value }))
            ),
            // Nothing says how many there are: a full page may be all of them, or only the newest.
            runs.length >= model.limit && h.div.key("older").class("row", "wrapping").children(
              h.span.class("muted").children(`The newest ${runs.length} runs are listed.`),
              model.limit < MOST_RUNS
                ? h.button.class("button").on("click", RunsPageMessage.ShowedOlder()).children("Show older runs")
                : h.span.class("muted").children("To open an older one, search for its whole id.")
            ),
            newest.length === 0
              ? h.p.class("muted").children(
                `No run matches. Choose "All" or clear the search.`,
                // A run older than the list still has its page: the way there, for whoever has its id.
                ...(looksLikeRunId(asked) ? [" An older one opens by its id: ", RunLink(h, asked), "."] : [])
              )
              : h.table.class("clickable", "stack").children(
                h.thead(h.tr(
                  ["Run", "About", "Agent", "Requested by", "Status", "Started"].map((c) =>
                    h.th.key(c).attr("scope", "col").children(c)
                  )
                )),
                h.tbody(newest.map(({ member, run: r }) =>
                  h.tr.key(r.id).class(member && "member").children(
                    // The run's link covers its row, so the whole row opens it.
                    Cell(h, "Run").children(
                      member && h.span.class("muted").attr("aria-label", "member of the run above").children("↳ "),
                      h.a.class("row-link").attr("href", runHref(r.id)).children(r.id),
                      r.trial === true && [" ", Badge(h, r.summary.test === undefined ? "trial" : "test")]
                    ),
                    Cell(h, "About").children(aboutRun(r)),
                    Cell(h, "Agent").children(r.agentId),
                    Cell(h, "Requested by").children(r.requester),
                    Cell(h, "Status").children(
                      Badge(h, r.status),
                      whyEnded(r) !== undefined && h.span.class("muted", "why").children(whyEnded(r))
                    ),
                    Cell(h, "Started").children(when(h, r.startedAt))
                  )
                ))
              )
          ]
        }
      })
    )
})
