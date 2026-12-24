import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetRun } from "../api/queries"
import { AppRoute } from "../routes"
import { failureText } from "../ui"
import { RunRecord } from "./RunRecord"

const RunViewMessage = UiSchema.TaggedEnum({ WaitedForRun: {} })

/**
 * A run a person starts is on record at once. One started otherwise (a member of a team, a schedule's) is known when its
 * worker reports it, a moment later: only a long silence is an error.
 */
const PATIENCE = "10 seconds"

/** Whether a failed read only says the run is not known yet. */
export const notFoundYet = (result: AsyncResult.AsyncResult<unknown, { readonly status: number }>) =>
  Option.exists(AsyncResult.error(result), (e) => e.status === 404)

/** A run's page under Runs, which its address opens. */
export const RunView = Html.component({
  name: "RunView",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ late: Schema.Boolean }),
  message: RunViewMessage,
  queries: { run: { query: GetRun, args: ({ props }) => ({ id: props.id }) } }
}).make({
  init: () => ({ late: false }),
  update: { WaitedForRun: ($) => $.evolve({ late: true }) },
  subscriptions: ({ model }) => [
    !model.late && Subscription.make(
      "patience",
      Stream.fromEffect(Effect.as(Effect.sleep(PATIENCE), RunViewMessage.WaitedForRun()))
    )
  ],
  view: (h, model) =>
    h.section(
      h.a.class("button").attr("href", AppRoute.Runs.href()).children("← All runs"),
      AsyncResult.match(h.queries.run, {
        onInitial: () =>
          h.div(
            h.h2.class("run-title").children(h.props.id),
            h.p.class("muted").attr("role", "status").children("Loading…")
          ),
        onFailure: (failure) =>
          h.div(
            h.h2.class("run-title").children(h.props.id),
            notFoundYet(failure) && !model.late
              ? h.p.class("muted").attr("role", "status").children("Waiting for the run to start…")
              : h.p.class("error").children(failureText(failure))
          ),
        onSuccess: ({ value }) => RunRecord(h, { key: value.run.id, props: { detail: value } })
      })
    )
})
