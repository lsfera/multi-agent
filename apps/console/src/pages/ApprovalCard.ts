import { ApprovalSchema, readRunId } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Decide } from "../api/commands"
import { GetRuns } from "../api/queries"
import { after } from "../time"
import { RunLink, when, Within } from "../ui"
import { amountText, fieldText, valueText } from "../words"

const ApprovalCardMessage = UiSchema.TaggedEnum({
  UpdatedReason: { reason: Schema.String },
  ClickedDecide: { approved: Schema.Boolean },
  SucceededDecide: { approved: Schema.Boolean },
  FailedDecide: { status: Schema.Number, reason: Schema.String }
})
export const ApprovalCardEvents = UiSchema.TaggedEnum({ Decided: { approved: Schema.Boolean } })

/** What becomes of a question nobody answers, and when. Nothing for one that does not say how long it waits. */
export const timeToAnswer = <M>(h: Html.H<M>, { askedAt, waitMs }: typeof ApprovalSchema.Type) =>
  askedAt === undefined || waitMs === undefined ? [] : [
    "If nobody answers ",
    Within(h, {
      key: "time to answer",
      props: { iso: after(askedAt, waitMs) }
    }),
    ", it is not done and the run ends."
  ]

/** A request waiting for a decision: what it would do, who asked, and the reason given with the decision. */
export const ApprovalCard = Html.component({
  name: "ApprovalCard",
  props: Schema.Struct({
    approval: ApprovalSchema,
    /** The card stands on the page of its run, so it does not lead there. */
    onRun: Schema.optional(Schema.Boolean),
    /** The reader asked for this and may not decide it. The API refuses it all the same; this says so before a click. */
    own: Schema.optional(Schema.Boolean)
  }),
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
    const run = runs.find((r) => r.id === approval.runId)
    const lead = runs.find((r) => r.id === run?.parent)
    // The amount stands at the top, so it is not repeated among the rest; none is shown for a tool that moves none.
    const atStake = approval.amount !== 0
    const facts = Object.entries(approval.summary ?? {})
      .filter(([k, v]) => !(atStake && k === "amount" && v === approval.amount))
    return h.div.class("card").attr("aria-label", `approval for ${approval.runId}`).children(
      // What it would do comes first, in the tool's own words, and how much is at stake.
      h.div.class("ask-head").children(
        h.h2(approval.toolDescription ?? approval.tool ?? "An action"),
        atStake && h.span.class("ask-amount").children(
          h.span.class("sr-only").children("Amount "),
          amountText(approval.amount)
        )
      ),
      h.div.class("muted").children(
        run === undefined ? "An agent" : h.strong(run.agentId),
        " wants to call ",
        h.code(approval.tool ?? "a tool"),
        `, for ${approval.requester}.`,
        ...(run === undefined ? [] : [" The run started ", when(h, run.startedAt, "run"), "."])
      ),
      lead !== undefined && h.div.class("muted").children(
        "Part of the work of ",
        h.strong(lead.agentId),
        "'s team, run ",
        RunLink(h, lead.id),
        "."
      ),
      approval.askedAt !== undefined && h.p.class("muted").children(
        "Asked ",
        when(h, approval.askedAt, "approval"),
        ". ",
        ...timeToAnswer(h, approval)
      ),
      facts.length > 0 && h.dl(
        facts.map(([k, v]) => h.div.key(k).children(h.dt(fieldText(k)), h.dd(valueText(k, v))))
      ),
      h.props.onRun !== true && h.div.children(
        RunLink(h, approval.runId, "See what the run did so far"),
        h.span.class("muted").children(` ${readRunId(approval.runId).short}`)
      ),
      h.props.own === true
        ? h.p.class("notice").children(
          "You asked for this yourself, and separation of duties is on: somebody else has to decide it."
        )
        : h.div.class("decide").children(
          h.input
            .attrs({ placeholder: "Reason (optional)", "aria-label": "Reason (optional)" })
            .value(model.reason)
            .on("input", ({ value }) => ApprovalCardMessage.UpdatedReason({ reason: value })),
          h.div.class("row").children(
            h.button.class("primary").disabled(sending)
              .on("click", ApprovalCardMessage.ClickedDecide({ approved: true })).children("Approve"),
            h.button.disabled(sending)
              .on("click", ApprovalCardMessage.ClickedDecide({ approved: false })).children("Reject")
          )
        ),
      model.error !== null && h.p.class("error").attr("role", "alert").children(model.error)
    )
  }
})
