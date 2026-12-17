import { RunEventSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetRuns } from "../api/queries"
import { Badge, RunLink } from "../ui"

const TeamRunsMessage = UiSchema.TaggedEnum({ Noop: {} })

/** What a lead handed out, a card for each member's run: what it was asked, how it is going and a way into it. */
export const TeamRuns = Html.component({
  name: "TeamRuns",
  props: Schema.Struct({ events: Schema.Array(RunEventSchema) }),
  model: Schema.Struct({}),
  message: TeamRunsMessage,
  queries: { runs: { query: GetRuns, args: () => ({}) } }
}).make({
  init: () => ({}),
  update: { Noop: ($) => $.model },
  view: (h) => {
    const all = h.props.events.flatMap((e) => e.kind === "delegation" && e.decision === "allow" ? e.tasks : [])
    if (all.length === 0) return h.div()
    const tasks = all.filter((t) => !t.peer)
    const elsewhere = all.filter((t) => t.peer)
    const ended = h.props.events.flatMap((e) => e.kind === "peer" ? [e] : [])
    const runs = AsyncResult.isSuccess(h.queries.runs) ? h.queries.runs.value : []
    return h.div(
      elsewhere.length > 0 && h.div.key("peers").children(
        h.h4("Asked of peers"),
        elsewhere.map((task) => {
          const answer = ended.find((e) => e.call === task.runId)
          return h.div.key(task.runId).class("card").attr("aria-label", `peer task ${task.runId}`).children(
            h.div(h.strong(task.agent), " ", Badge(h, answer?.status ?? "waiting")),
            h.div.class("wrap", "muted").children(task.task)
          )
        })
      ),
      tasks.length > 0 && h.h4.key("team").children("Team"),
      tasks.map((task) => {
        const run = runs.find((r) => r.id === task.runId)
        return h.div.key(task.runId).class("card").attr("aria-label", `member run ${task.runId}`).children(
          h.div(
            h.strong(task.agent),
            " ",
            Badge(h, run?.status ?? "not started"),
            " ",
            run === undefined ? h.span.class("muted").children(task.runId) : RunLink(h, task.runId)
          ),
          h.div.class("wrap", "muted").children(task.task)
        )
      })
    )
  }
})
