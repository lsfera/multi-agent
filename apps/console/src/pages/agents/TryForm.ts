import { SavedAgentSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { TryAgent } from "../../api/commands"
import { DEFAULT_QUESTION, FIRST_MESSAGE } from "../../forms"
import { openRun } from "../../routes"
import { aria, Missing } from "../../ui"
import { at, failedWith, Pair, without } from "./helpers"

// ---- Trying an agent ----

const TryFormMessage = UiSchema.TaggedEnum({
  UpdatedMessage: { value: Schema.String },
  UpdatedInputName: { index: Schema.Number, value: Schema.String },
  UpdatedInputValue: { index: Schema.Number, value: Schema.String },
  RemovedInput: { index: Schema.Number },
  AddedInput: {},
  SubmittedTrial: {},
  SucceededTryAgent: { runId: Schema.String },
  Failed: { reason: Schema.String }
})

/** What a trial is given: a first message for an agent that talks, otherwise named fields, as a job's input. */
export const TryForm = Html.component({
  name: "TryForm",
  props: Schema.Struct({ agent: SavedAgentSchema }),
  model: Schema.Struct({
    message: Schema.String,
    inputs: Schema.Array(Pair),
    error: Schema.NullOr(Schema.String)
  }),
  message: TryFormMessage
}).make({
  init: () => ({ message: "", inputs: [{ name: "question", value: DEFAULT_QUESTION }], error: null }),
  update: {
    UpdatedMessage: ($, { value }) => $.evolve({ message: value }),
    UpdatedInputName: ($, { index, value }) =>
      $.evolve({ inputs: (l) => at(l, index, (f) => ({ ...f, name: value })) }),
    UpdatedInputValue: ($, { index, value }) => $.evolve({ inputs: (l) => at(l, index, (f) => ({ ...f, value })) }),
    RemovedInput: ($, { index }) => $.evolve({ inputs: (l) => without(l, index) }),
    AddedInput: ($) => $.evolve({ inputs: (l) => [...l, { name: "", value: "" }] }),
    SubmittedTrial: ($) => {
      const a = $.props.agent
      const talks = a.spec.conversation === true
      const names = $.model.inputs.map((f) => f.name.trim())
      // A message left empty is the one its box shows.
      const complete = talks || (names.every(Boolean) && new Set(names).size === names.length)
      if (!complete) return $.model
      const input = talks
        ? { message: $.model.message.trim() || FIRST_MESSAGE }
        : Object.fromEntries($.model.inputs.map((f) => [f.name.trim(), f.value]))
      return $.evolve({ error: null }).run(
        TryAgent.make({ agentId: a.id, input }).pipe(Command.match({
          onSuccess: ({ runId }) => TryFormMessage.SucceededTryAgent({ runId }),
          onFailure: failedWith(TryFormMessage.Failed)
        }))
      )
    },
    // The trial's page is where to watch it; Back returns here.
    SucceededTryAgent: ($, { runId }) => $.run(openRun(runId, $.props.agent.spec.conversation === true)),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const a = h.props.agent
    const talks = a.spec.conversation === true
    const names = m.inputs.map((f) => f.name.trim())
    const complete = talks || (names.every(Boolean) && new Set(names).size === names.length)
    const sending = h.isRunning(TryAgent)
    return h.form.class("card").attr("aria-label", `try ${a.id}`).on("submit", TryFormMessage.SubmittedTrial())
      .children(
        h.p.class("muted").children(
          "A trial runs this version as you: it reads for real, with the tenant's keys, and stops before its first "
            + "change, showing what it would have sent. It is listed under Runs as a trial."
        ),
        talks
          ? h.input.attrs({ "aria-label": "Your first message", placeholder: FIRST_MESSAGE, maxlength: "4000" })
            .value(m.message).on("input", ({ value }) => TryFormMessage.UpdatedMessage({ value }))
          : h.fieldset(
            h.legend("What it is given"),
            ...m.inputs.map((f, i) =>
              h.div.key(String(i)).class("row").children(
                h.input.attr("aria-label", `try input ${i + 1} name`).value(f.name)
                  .on("input", ({ value }) => TryFormMessage.UpdatedInputName({ index: i, value })),
                h.input.attr("aria-label", `try input ${i + 1} value`).class("grow").value(f.value)
                  .on("input", ({ value }) => TryFormMessage.UpdatedInputValue({ index: i, value })),
                h.button.attr("type", "button").on("click", TryFormMessage.RemovedInput({ index: i }))
                  .children("Remove")
              )
            ),
            h.button.attr("type", "button").on("click", TryFormMessage.AddedInput()).children("Add input")
          ),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
        h.div.class("row", "wrapping").children(
          h.button.class("primary").attr("type", "submit").disabled(sending || !complete)
            .children(sending ? "Starting…" : "Start trial"),
          !complete && Missing(
            h,
            [
              !names.every(Boolean) && "a name for each input",
              new Set(names).size !== names.length && "different names"
            ]
          )
        )
      )
  }
})
