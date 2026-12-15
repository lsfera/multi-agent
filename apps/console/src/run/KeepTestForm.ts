import { MatchSchema, RunDetailSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { KeepTest } from "../api/commands"
import { expectationsOf, keptEndOf, proposeExpectations, suggestedTestId } from "./model"

const MATCHES: ReadonlyArray<readonly [typeof MatchSchema.Type, string]> = [
  ["equals", "is"],
  ["same_items", "has the same items as"],
  ["contains", "contains"]
]
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/

const ExpectRowSchema = Schema.Struct({
  field: Schema.String,
  include: Schema.Boolean,
  match: MatchSchema,
  value: Schema.String
})

const KeepTestMessage = UiSchema.TaggedEnum({
  ClickedKeep: {},
  ClickedCancel: {},
  UpdatedId: { id: Schema.String },
  UpdatedName: { name: Schema.String },
  ToggledField: { index: Schema.Number, include: Schema.Boolean },
  ChoseMatch: { index: Schema.Number, match: MatchSchema },
  UpdatedExpected: { index: Schema.Number, value: Schema.String },
  SubmittedTest: {},
  SucceededKeepTest: { id: Schema.String },
  FailedKeepTest: { reason: Schema.String }
})

/**
 * Keeps a finished run as a test of its agent: what it was given, what each tool answered and what the person said,
 * and what its end must hold, proposed from this run and edited here. A test answers from that recording, so running
 * it calls nothing; the model is live.
 */
export const KeepTestForm = Html.component({
  name: "KeepTestForm",
  props: Schema.Struct({ detail: RunDetailSchema }),
  model: Schema.Struct({
    open: Schema.Boolean,
    id: Schema.String,
    name: Schema.String,
    rows: Schema.Array(ExpectRowSchema),
    error: Schema.NullOr(Schema.String),
    kept: Schema.NullOr(Schema.String)
  }),
  message: KeepTestMessage
}).make({
  init: ($) => ({
    open: false,
    id: suggestedTestId($.props.detail),
    name: `Kept from ${$.props.detail.run.id}`.slice(0, 100),
    rows: proposeExpectations(keptEndOf($.props.detail)?.fields ?? {}),
    error: null,
    kept: null
  }),
  update: {
    ClickedKeep: ($) => $.evolve({ open: true }),
    ClickedCancel: ($) => $.evolve({ open: false }),
    UpdatedId: ($, { id }) => $.evolve({ id }),
    UpdatedName: ($, { name }) => $.evolve({ name }),
    ToggledField: ($, { include, index }) =>
      $.evolve({ rows: (rows) => rows.map((r, i) => i === index ? { ...r, include } : r) }),
    ChoseMatch: ($, { index, match }) =>
      $.evolve({ rows: (rows) => rows.map((r, i) => i === index ? { ...r, match } : r) }),
    UpdatedExpected: ($, { index, value }) =>
      $.evolve({ rows: (rows) => rows.map((r, i) => i === index ? { ...r, value } : r) }),
    SubmittedTest: ($) => {
      const expect = expectationsOf($.model.rows)
      const name = $.model.name.trim()
      if (!ID.test($.model.id) || name === "" || Object.keys(expect).length === 0) return $.model
      return $.evolve({ error: null }).run(
        KeepTest.make({ runId: $.props.detail.run.id, id: $.model.id, name, expect }).pipe(Command.match({
          onSuccess: (saved) => KeepTestMessage.SucceededKeepTest({ id: saved.id }),
          onFailure: (e) => KeepTestMessage.FailedKeepTest({ reason: e.message })
        }))
      )
    },
    SucceededKeepTest: ($, { id }) =>
      $.evolve({
        kept: `Kept as test ${id} of ${$.props.detail.run.agentId}. Run it from Agents, under the agent's tests.`
      }),
    FailedKeepTest: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, model) => {
    const { detail } = h.props
    const end = keptEndOf(detail)
    if (end === undefined) return h.div
    if (model.kept !== null) return h.div(h.p.class("muted").attr("role", "status").children(model.kept))
    if (!model.open) return h.div(h.button.on("click", KeepTestMessage.ClickedKeep()).children("Keep as a test"))
    const expect = expectationsOf(model.rows)
    const left = Object.keys(end.fields).filter((k) => !model.rows.some((r) => r.field === k))
    const complete = ID.test(model.id) && model.name.trim() !== "" && Object.keys(expect).length > 0
    return h.form.class("card").attr("aria-label", "keep as a test")
      .on("submit", KeepTestMessage.SubmittedTest())
      .children(
        h.h4(`Keep as a test of ${detail.run.agentId}`),
        h.p.class("muted").children(
          "The test keeps this run's input, what each tool answered and what the person said. When it runs, the model "
            + "is live and tools are answered from that recording: a call the recording does not have fails the test, "
            + "and nothing is sent to any system. Whoever may read runs can read it, so it holds whatever this run read."
        ),
        h.div.class("row").children(
          h.input.attrs({ "aria-label": "test id", maxlength: "63" }).value(model.id)
            .on("input", ({ value }) => KeepTestMessage.UpdatedId({ id: value })),
          h.input.attrs({ "aria-label": "test name", maxlength: "100" }).class("grow").value(model.name)
            .on("input", ({ value }) => KeepTestMessage.UpdatedName({ name: value }))
        ),
        !ID.test(model.id) && h.p.class("error").children(`The id is lower case letters, digits and "-".`),
        h.fieldset(
          h.legend(`What ${end.what} must hold`),
          model.rows.map((r, i) =>
            h.div.key(r.field).class("row").children(
              h.label(
                h.input.attrs({ type: "checkbox", "aria-label": `check ${r.field}` }).checked(r.include)
                  .on("change", ({ checked }) => KeepTestMessage.ToggledField({ index: i, include: checked })),
                ` ${r.field}`
              ),
              h.select.attr("aria-label", `how ${r.field} is checked`).value(r.match)
                .on("change", ({ value }) => {
                  const match = MATCHES.find(([m]) => m === value)?.[0]
                  return match === undefined ? undefined : KeepTestMessage.ChoseMatch({ index: i, match })
                })
                .children(MATCHES.map(([m, text]) => h.option.key(m).attr("value", m).children(text))),
              h.input.attrs({ "aria-label": `expected ${r.field}`, maxlength: "2000" }).class("grow").value(r.value)
                .on("input", ({ value }) => KeepTestMessage.UpdatedExpected({ index: i, value }))
            )
          ),
          model.rows.length === 0 &&
            h.p.class("muted").children("Nothing here can be checked: no field is a value or a list."),
          left.length > 0 && h.p.class("muted").children(`Not checkable, so left out: ${left.join(", ")}.`)
        ),
        model.error !== null && h.p.class("error").children(model.error),
        h.div.class("row").children(
          h.button.class("primary").attr("type", "submit").disabled(h.isRunning(KeepTest) || !complete)
            .children("Keep test"),
          h.button.attr("type", "button").on("click", KeepTestMessage.ClickedCancel()).children("Cancel")
        )
      )
  }
})
