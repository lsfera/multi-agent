import { ApprovalSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetApprovals } from "../api/queries"
import { Badge, EmptyState, failureText, Loading, PageHeader, Problem, RunLink, when } from "../ui"
import { ApprovalCard } from "./ApprovalCard"

const ApprovalsPageMessage = UiSchema.TaggedEnum({
  DecidedApproval: { approval: ApprovalSchema, approved: Schema.Boolean }
})

/** What waits for this approver, and what was decided lately. */
export const ApprovalsPage = Html.component({
  name: "ApprovalsPage",
  model: Schema.Struct({
    decided: Schema.NullOr(Schema.Struct({ approval: ApprovalSchema, approved: Schema.Boolean }))
  }),
  message: ApprovalsPageMessage,
  queries: {
    pending: { query: GetApprovals, args: () => ({ status: "pending" as const }) },
    all: { query: GetApprovals, args: () => ({}) }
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
    return h.section(
      PageHeader(h, "Approvals waiting for you"),
      model.decided !== null && h.p.class("notice").attr("role", "status").children(
        `You ${model.decided.approved ? "approved" : "rejected"} ${
          model.decided.approval.tool ?? "the action"
        } for run `,
        RunLink(h, model.decided.approval.runId),
        `. ${model.decided.approved ? "The run goes on." : "Nothing was done; the run goes on without it."}`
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
                props: { approval },
                onEmit: { Decided: ({ approved }) => ApprovalsPageMessage.DecidedApproval({ approval, approved }) }
              })
            )
      }),
      h.h3("Recently decided"),
      AsyncResult.isSuccess(h.queries.all) && history.length === 0 &&
        h.p.class("muted").children("Nothing has been decided yet."),
      history.length > 0 && h.table(
        h.thead(h.tr(
          ["Run", "Tool", "Amount", "Requester", "Decision", "By", "When", "Reason"].map((c) => h.th.key(c).children(c))
        )),
        h.tbody(history.map((a) =>
          h.tr.key(a.id).children(
            h.td(RunLink(h, a.runId)),
            h.td(a.tool ?? ""),
            h.td(String(a.amount)),
            h.td(a.requester),
            h.td(Badge(h, a.status)),
            h.td(a.decidedBy ?? ""),
            h.td(a.decidedAt === undefined ? null : when(h, a.decidedAt)),
            h.td(a.reason ?? "")
          )
        ))
      )
    )
  }
})
