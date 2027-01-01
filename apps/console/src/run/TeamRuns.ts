import { RunEventSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetRun } from "../api/queries"
import { Badge, RunLink } from "../ui"

const TeamRunsMessage = UiSchema.TaggedEnum({ Noop: {} })

/** What a lead handed out, a card for each member's run: what it was asked, how it is going and a way into it. */
export const TeamRuns = Html.component({
  name: "TeamRuns",
  props: Schema.Struct({
    events: Schema.Array(RunEventSchema),
    /** The run these are of has ended: nothing more will come. */
    ended: Schema.Boolean,
    /** It was a trial, which stops before asking a peer. */
    trial: Schema.Boolean
  }),
  model: Schema.Struct({}),
  message: TeamRunsMessage,
  // Each member's run on its own: a lead of long ago has members the newest runs no longer include.
  queries: {
    members: {
      queryMany: GetRun,
      args: ({ props }) =>
        props.events.flatMap((e) =>
          e.kind === "delegation" && e.decision === "allow"
            ? e.tasks.filter((t) => t.peer !== true).map((t) => ({ id: t.runId }))
            : []
        )
    }
  }
}).make({
  init: () => ({}),
  update: { Noop: ($) => $.model },
  view: (h) => {
    const all = h.props.events.flatMap((e) => e.kind === "delegation" && e.decision === "allow" ? e.tasks : [])
    if (all.length === 0) return h.div()
    const answers = h.props.events.flatMap((e) => e.kind === "peer" ? [e] : [])
    // Older records do not flag a peer's task: one that a peer of that name answered was.
    const isPeer = (t: (typeof all)[number]) => t.peer === true || answers.some((e) => e.peer === t.agent)
    const tasks = all.filter((t) => !isPeer(t))
    const elsewhere = all.filter(isPeer)
    const unanswered = h.props.trial ? "not sent" : h.props.ended ? "no answer recorded" : "waiting"
    const runs = h.queries.members.flatMap(({ result }) => AsyncResult.isSuccess(result) ? [result.value.run] : [])
    return h.div(
      elsewhere.length > 0 && h.div.key("peers").children(
        h.h3("Asked of remote agents"),
        elsewhere.map((task) => {
          const answer = answers.find((e) => e.call === task.runId) ??
            answers.find((e) => e.call === undefined && e.peer === task.agent)
          return h.div.key(task.runId).class("card").attr("aria-label", `remote agent task ${task.runId}`).children(
            h.div(h.strong(task.agent), " ", Badge(h, answer?.status ?? unanswered)),
            h.div.class("wrap", "muted").children(task.task)
          )
        })
      ),
      tasks.length > 0 && h.h3.key("team").children("Team"),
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
