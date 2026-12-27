import { ApprovalSchema, UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetApprovals, GetSettings } from "../api/queries"
import { Badge, Cell, EmptyState, failureText, Loading, PageHeader, Problem, RunLink, when } from "../ui"
import { amountText } from "../words"
import { ApprovalCard } from "./ApprovalCard"

const ApprovalsPageMessage = UiSchema.TaggedEnum({
  DecidedApproval: { approval: ApprovalSchema, approved: Schema.Boolean }
})

/** What waits for this approver, and what was decided lately. */
export const ApprovalsPage = Html.component({
  name: "ApprovalsPage",
  props: Schema.Struct({ user: UserSchema }),
  model: Schema.Struct({
    decided: Schema.NullOr(Schema.Struct({ approval: ApprovalSchema, approved: Schema.Boolean }))
  }),
  message: ApprovalsPageMessage,
  queries: {
    pending: { query: GetApprovals, args: () => ({ status: "pending" as const }) },
    all: { query: GetApprovals, args: () => ({}) },
    settings: { query: GetSettings, args: () => ({}) }
  }
}).make({
  init: () => ({ decided: null }),
  update: {
    DecidedApproval: ($, { approval, approved }) => $.evolve({ decided: { approval, approved } })
  },
  view: (h, model) => {
    const history = AsyncResult.isSuccess(h.queries.all)
      ? h.queries.all.value
        .filter((a) => a.status !== "pending")
        .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""))
      : []
    const separated = AsyncResult.isSuccess(h.queries.settings) && h.queries.settings.value.separationOfDuties
    return h.section(
      PageHeader(
        h,
        "Approvals waiting for you",
        "An agent stops here before it changes something. Nothing happens until you approve; if you reject it, or "
          + "nobody answers in time, it is not done and the run ends."
      ),
      model.decided !== null && h.p.class("notice").attr("role", "status").children(
        `You ${model.decided.approved ? "approved" : "rejected"} ${
          model.decided.approval.tool ?? "the action"
        } for run `,
        RunLink(h, model.decided.approval.runId),
        `. ${model.decided.approved ? "The run goes on." : "Nothing was done, and the run ended there."}`
      ),
      AsyncResult.match(h.queries.pending, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value }) =>
          value.length === 0
            ? EmptyState(
              h,
              "Nothing is waiting.",
              "An approval appears here when an agent asks for one you may decide."
            )
            : value.map((approval) =>
              ApprovalCard(h, {
                key: approval.id,
                props: { approval, own: separated && approval.requester === h.props.user.id },
                onEmit: { Decided: ({ approved }) => ApprovalsPageMessage.DecidedApproval({ approval, approved }) }
              })
            )
      }),
      h.h2("Recently decided"),
      AsyncResult.isFailure(h.queries.all) && Problem(h, failureText(h.queries.all)),
      AsyncResult.isSuccess(h.queries.all) && history.length === 0 &&
        h.p.class("muted").children("Nothing has been decided yet."),
      history.length > 0 && h.table.class("stack").children(
        h.thead(h.tr(
          ["Run", "Asked to", "Amount", "For", "Decision", "By", "When", "Reason"].map((c) =>
            h.th.key(c).attr("scope", "col").children(c)
          )
        )),
        h.tbody(history.map((a) =>
          h.tr.key(a.id).children(
            Cell(h, "Run").children(RunLink(h, a.runId)),
            Cell(h, "Asked to").children(a.toolDescription ?? a.tool ?? ""),
            Cell(h, "Amount").children(a.amount !== 0 ? amountText(a.amount) : ""),
            Cell(h, "For").children(a.requester),
            Cell(h, "Decision").children(Badge(h, a.status)),
            Cell(h, "By").children(a.decidedBy ?? ""),
            Cell(h, "When").children(a.decidedAt === undefined ? null : when(h, a.decidedAt, a.id)),
            Cell(h, "Reason").children(a.reason ?? "")
          )
        ))
      )
    )
  }
})
