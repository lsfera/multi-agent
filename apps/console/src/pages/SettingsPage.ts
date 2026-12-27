import type { SettingsView } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { SaveSettings } from "../api/commands"
import { GetSettings } from "../api/queries"
import { AppRoute } from "../routes"
import { failureText, Loading, PageHeader, Problem, when } from "../ui"
import { count } from "../words"

const SettingsPageMessage = UiSchema.TaggedEnum({
  ToggledSeparation: { on: Schema.Boolean },
  ToggledCap: { on: Schema.Boolean },
  UpdatedCap: { cap: Schema.String },
  ClickedSave: {},
  SucceededSaveSettings: {},
  FailedSaveSettings: { reason: Schema.String }
})

type H = Html.H<typeof SettingsPageMessage.Type>

/** Whether a chat is told when an approval waits. Whoever runs the platform sets it, so there is nothing to change here. */
const chat = (h: H, { channel }: SettingsView) =>
  h.div.class("card").children(
    h.h2("Who is told that an approval waits"),
    h.p.children(
      channel === undefined
        ? "Nobody: approvers find it in the console, when they look. Whoever runs the platform can name a chat channel of yours that is told."
        : "A chat channel of yours is told within some 10 seconds. The message says what waits and until when, and approvers answer in the console."
    ),
    channel !== undefined && channel.untold > 0 && h.p.class("notice").children(
      h.strong("The channel takes no message:"),
      ` it was not told of ${count(channel.untold, "approval")} that ${channel.untold === 1 ? "waits" : "wait"}`,
      channel.since !== undefined &&
        [channel.untold === 1 ? ", asked for " : ", the first asked for ", when(h, channel.since, "channel ")],
      ". It is tried again. Whoever runs the platform can see why."
    )
  )

/** The rules every agent of the tenant is held to. */
export const SettingsPage = Html.component({
  name: "SettingsPage",
  // What the person changed; `null`: as the tenant has it.
  model: Schema.Struct({
    separation: Schema.NullOr(Schema.Boolean),
    capped: Schema.NullOr(Schema.Boolean),
    cap: Schema.NullOr(Schema.String),
    /** What came of the last save, until something changes again. */
    outcome: Schema.NullOr(Schema.Struct({ text: Schema.String, failed: Schema.Boolean }))
  }),
  message: SettingsPageMessage,
  queries: { settings: { query: GetSettings, args: () => ({}) } }
}).make({
  init: () => ({ separation: null, capped: null, cap: null, outcome: null }),
  update: {
    ToggledSeparation: ($, { on }) => $.evolve({ separation: on, outcome: null }),
    ToggledCap: ($, { on }) => $.evolve({ capped: on, outcome: null }),
    UpdatedCap: ($, { cap }) => $.evolve({ cap, outcome: null }),
    ClickedSave: ($) => {
      const settings = $.queries.settings
      if (!AsyncResult.isSuccess(settings)) return $.model
      const cap = $.model.cap ?? String(settings.value.amountCap)
      const amountCap = Number(cap)
      if (cap.trim() === "" || !Number.isSafeInteger(amountCap) || amountCap < 0) {
        return $.evolve({ outcome: { text: "The limit must be a whole number, 0 or more.", failed: true } })
      }
      return $.evolve({ outcome: null }).run(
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
    SucceededSaveSettings: ($) => $.evolve({ outcome: { text: "Saved.", failed: false } }),
    FailedSaveSettings: ($, { reason }) => $.evolve({ outcome: { text: reason, failed: true } })
  },
  view: (h, model) =>
    h.section(
      PageHeader(
        h,
        "Tenant settings",
        "Rules every agent of this tenant is held to, whoever runs it. Each change is kept in the audit trail."
      ),
      AsyncResult.match(h.queries.settings, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: settings }) => {
          const separation = model.separation ?? settings.separationOfDuties
          const capped = model.capped ?? settings.amountCapped
          return h.div.class("card").children(
            h.h2("Who may approve"),
            h.label(
              h.input.attr("type", "checkbox").checked(separation)
                .on("change", ({ checked }) => SettingsPageMessage.ToggledSeparation({ on: checked })),
              " Separation of duties: nobody can approve their own request"
            ),
            h.p.class("muted").children(
              "Turning this off lets a requester who is also an approver decide their own requests."
            ),
            h.h2.class("next-section").children("How much one call may move"),
            h.label(
              h.input.attr("type", "checkbox").checked(capped)
                .on("change", ({ checked }) => SettingsPageMessage.ToggledCap({ on: checked })),
              " Cap what one tool call may move"
            ),
            h.label(
              "At most",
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
            !capped && h.p.class("notice").children(
              h.strong("Off:"),
              " any amount can be paid once someone approves it. The approver is the only check on the amount."
            ),
            h.div.class("row", "wrapping").children(
              h.button.class("primary").attr("type", "button").disabled(h.isRunning(SaveSettings))
                .on("click", SettingsPageMessage.ClickedSave()).children("Save"),
              model.outcome !== null && h.span.class(model.outcome.failed ? "error" : "muted")
                .attr("role", model.outcome.failed ? "alert" : "status").children(model.outcome.text)
            )
          )
        }
      }),
      AsyncResult.isSuccess(h.queries.settings) && chat(h, h.queries.settings.value),
      h.p.class("muted").children(
        "The agents this tenant has, and what each may call, are under ",
        h.a.attr("href", AppRoute.Agents.href()).children("Agents"),
        "."
      )
    )
})
