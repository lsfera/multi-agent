import { ApprovalSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Decide } from "../api/commands"
import { GetRuns } from "../api/queries"
import { RunLink } from "../ui"

const ApprovalCardMessage = UiSchema.TaggedEnum({
  UpdatedReason: { reason: Schema.String },
  ClickedDecide: { approved: Schema.Boolean },
  SucceededDecide: { approved: Schema.Boolean },
  FailedDecide: { status: Schema.Number, reason: Schema.String }
})
export const ApprovalCardEvents = UiSchema.TaggedEnum({ Decided: { approved: Schema.Boolean } })

/** A request waiting for a decision: what it would do, who asked, and the reason given with the decision. */
export const ApprovalCard = Html.component({
  name: "ApprovalCard",
  props: Schema.Struct({ approval: ApprovalSchema }),
  model: Schema.Struct({ reason: Schema.String, error: Schema.NullOr(Schema.String) }),
  message: ApprovalCardMessage,
  events: ApprovalCardEvents,
  // A question waits on a run that is still going, and so does its lead: the runs going are all it needs.
  queries: { runs: { query: GetRuns, args: () => ({ open: true }) } }
}).make({
  init: () => ({ reason: "", error: null }),
  update: {
    UpdatedReason: ($, { reason }) => $.evolve({ reason }),
    ClickedDecide: ($, { approved }) =>
      $.evolve({ error: null }).run(
        Decide.make({
          approvalId: $.props.approval.id,
          approved,
          ...($.model.reason === "" ? {} : { reason: $.model.reason })
        }).pipe(Command.match({
          onSuccess: () => ApprovalCardMessage.SucceededDecide({ approved }),
          onFailure: (e) => ApprovalCardMessage.FailedDecide({ status: e.status, reason: e.message })
        }))
      ),
    SucceededDecide: ($, { approved }) => $.emit(ApprovalCardEvents.Decided({ approved })),
    FailedDecide: ($, { reason, status }) =>
      $.evolve({
        error: status === 403
          ? "You are not allowed to decide this request. If separation of duties is on, you cannot approve your own request."
          : reason
      })
  },
  view: (h, model) => {
    const { approval } = h.props
    const sending = h.isRunning(Decide)
    // A member's run asks on behalf of a team: say whose.
    const runs = AsyncResult.isSuccess(h.queries.runs) ? h.queries.runs.value : []
    const lead = runs.find((r) => r.id === runs.find((m) => m.id === approval.runId)?.parent)
    return h.div.class("card").attr("aria-label", `approval for ${approval.runId}`).children(
      h.div(h.strong(approval.tool ?? "Action"), " for run ", RunLink(h, approval.runId)),
      lead !== undefined && h.div("Part of the work of ", h.strong(lead.agentId), "'s team, run ", RunLink(h, lead.id)),
      approval.toolDescription !== undefined && h.div.class("muted").children(approval.toolDescription),
      h.dl(
        Object.entries(approval.summary ?? { amount: approval.amount }).map(([k, v]) =>
          h.div.key(k).children(h.dt(k), h.dd(String(v)))
        )
      ),
      h.div.class("muted").children(`Requested by ${approval.requester}`),
      h.input
        .attrs({ placeholder: "Reason (optional)", "aria-label": "Reason (optional)" })
        .value(model.reason)
        .on("input", ({ value }) => ApprovalCardMessage.UpdatedReason({ reason: value })),
      h.div.class("row").children(
        h.button.class("primary").disabled(sending)
          .on("click", ApprovalCardMessage.ClickedDecide({ approved: true })).children("Approve"),
        h.button.disabled(sending)
          .on("click", ApprovalCardMessage.ClickedDecide({ approved: false })).children("Reject")
      ),
      model.error !== null && h.p.class("error").attr("role", "alert").children(model.error)
    )
  }
})
