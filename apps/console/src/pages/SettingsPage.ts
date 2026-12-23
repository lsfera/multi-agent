import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ForgetAgent, SaveSettings } from "../api/commands"
import { GetAgents, GetSettings } from "../api/queries"
import { ConfirmButton, failureText, Loading, PageHeader, Problem } from "../ui"

const SettingsPageMessage = UiSchema.TaggedEnum({
  ToggledSeparation: { on: Schema.Boolean },
  ToggledCap: { on: Schema.Boolean },
  UpdatedCap: { cap: Schema.String },
  ClickedSave: {},
  SucceededSaveSettings: {},
  FailedSaveSettings: { reason: Schema.String },
  ConfirmedForget: { agentId: Schema.String },
  SucceededForget: { agentId: Schema.String },
  FailedForget: { reason: Schema.String }
})

/** The tenant's settings and the agents its workers serve. */
export const SettingsPage = Html.component({
  name: "SettingsPage",
  // What the person changed; `null`: as the tenant has it.
  model: Schema.Struct({
    separation: Schema.NullOr(Schema.Boolean),
    capped: Schema.NullOr(Schema.Boolean),
    cap: Schema.NullOr(Schema.String),
    message: Schema.NullOr(Schema.String),
    /** What came of forgetting an agent. */
    forgot: Schema.NullOr(Schema.String)
  }),
  message: SettingsPageMessage,
  queries: {
    settings: { query: GetSettings, args: () => ({}) },
    agents: { query: GetAgents, args: () => ({}) }
  }
}).make({
  init: () => ({ separation: null, capped: null, cap: null, message: null, forgot: null }),
  update: {
    ToggledSeparation: ($, { on }) => $.evolve({ separation: on }),
    ToggledCap: ($, { on }) => $.evolve({ capped: on }),
    UpdatedCap: ($, { cap }) => $.evolve({ cap }),
    ClickedSave: ($) => {
      const settings = $.queries.settings
      if (!AsyncResult.isSuccess(settings)) return $.model
      const cap = $.model.cap ?? String(settings.value.amountCap)
      const amountCap = Number(cap)
      if (cap.trim() === "" || !Number.isSafeInteger(amountCap) || amountCap < 0) {
        return $.evolve({ message: "The limit must be a whole number, 0 or more." })
      }
      return $.evolve({ message: null }).run(
        SaveSettings.make({
          separationOfDuties: $.model.separation ?? settings.value.separationOfDuties,
          amountCapped: $.model.capped ?? settings.value.amountCapped,
          amountCap
        }).pipe(Command.match({
          onSuccess: () => SettingsPageMessage.SucceededSaveSettings(),
          onFailure: (e) => SettingsPageMessage.FailedSaveSettings({ reason: e.message })
        }))
      )
    },
    SucceededSaveSettings: ($) => $.evolve({ message: "Saved." }),
    FailedSaveSettings: ($, { reason }) => $.evolve({ message: reason }),
    ConfirmedForget: ($, { agentId }) =>
      $.evolve({ forgot: null }).run(
        ForgetAgent.make({ agentId }).pipe(Command.match({
          onSuccess: () => SettingsPageMessage.SucceededForget({ agentId }),
          onFailure: (e) => SettingsPageMessage.FailedForget({ reason: e.message })
        }))
      ),
    SucceededForget: ($, { agentId }) =>
      $.evolve({
        forgot:
          `Forgot ${agentId}. If a worker still serves it, it is back within seconds: look again before you use its id.`
      }),
    FailedForget: ($, { reason }) => $.evolve({ forgot: reason })
  },
  view: (h, model) =>
    h.section(
      PageHeader(h, "Tenant settings"),
      AsyncResult.match(h.queries.settings, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: settings }) => {
          const separation = model.separation ?? settings.separationOfDuties
          const capped = model.capped ?? settings.amountCapped
          return h.div.class("card").children(
            h.label(
              h.input.attr("type", "checkbox").checked(separation)
                .on("change", ({ checked }) => SettingsPageMessage.ToggledSeparation({ on: checked })),
              " Separation of duties: nobody can approve their own request"
            ),
            h.p.class("muted").children(
              "Turning this off lets a requester who is also an approver decide their own requests."
            ),
            h.label(
              h.input.attr("type", "checkbox").checked(capped)
                .on("change", ({ checked }) => SettingsPageMessage.ToggledCap({ on: checked })),
              " Cap what one tool call may move"
            ),
            " ",
            h.label(
              "at most ",
              h.input
                .attrs({ type: "number", min: "0", step: "1", "aria-label": "Most one tool call may move" })
                .value(model.cap ?? String(settings.amountCap))
                .disabled(!capped)
                .on("input", ({ value }) => SettingsPageMessage.UpdatedCap({ cap: value }))
            ),
            h.p.class("muted").children(
              "In the tool's currency. No approval lifts it, and a fraction counts as the next whole number, so "
                + "1000.40 is over a limit of 1000. A change holds for runs already under way, from their next call."
            ),
            !capped && h.p.class("muted").children(
              h.strong("Off:"),
              " any amount can be paid once someone approves it. The approver is the only check on the amount."
            ),
            h.p.class("muted").children("Changes are recorded in the audit trail."),
            h.button.class("primary").disabled(h.isRunning(SaveSettings))
              .on("click", SettingsPageMessage.ClickedSave()).children("Save"),
            model.message !== null && h.span.class("muted").children(` ${model.message}`)
          )
        }
      }),
      h.h3("Agents"),
      model.forgot !== null && h.p.class("notice").attr("role", "status").children(model.forgot),
      AsyncResult.isSuccess(h.queries.agents) &&
        h.queries.agents.value.map((a) =>
          h.div.key(a.id).class("card").attr("aria-label", `registered agent ${a.id}`).children(
            h.div(
              h.strong(a.name),
              " ",
              h.span.class("muted").children(`${a.id} · risk tier ${a.riskTier} · up to ${a.limits.maxSteps} steps`)
            ),
            h.div.class("muted").children(a.description),
            h.table(
              h.thead(
                h.tr(["Tool", "Effect", "Data", "Capability", "Description"].map((c) => h.th.key(c).children(c)))
              ),
              h.tbody(a.tools.map((t) =>
                h.tr.key(t.name).children(
                  h.td(h.code(t.name)),
                  h.td(
                    h.span.class("badge", `badge-${t.sideEffect === "write" ? "pending" : "approved"}`)
                      .children(t.sideEffect)
                  ),
                  h.td(t.classification),
                  h.td(t.capability),
                  h.td(t.description)
                )
              ))
            ),
            h.div.class("muted").children("Which calls need approval is decided by policy, not by the agent."),
            a.source !== "console" && h.div.class("row", "wrapping").children(
              ConfirmButton(h, {
                key: `forget ${a.id}`,
                props: {
                  label: "Forget",
                  confirm: "Click again to forget this agent",
                  busy: h.isRunning(ForgetAgent)
                },
                onEmit: { Confirmed: () => SettingsPageMessage.ConfirmedForget({ agentId: a.id }) }
              }),
              h.span.class("muted").children(
                "It comes from git. If its file is gone and no worker serves it any more, forget it: its id is then free."
              )
            )
          )
        )
    )
})
