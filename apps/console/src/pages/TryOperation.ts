import type { ApiParameterSchema } from "@agent-platform/contracts"
import { ApiToolSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { TryIntegration } from "../api/commands"
import { fieldText, tryFailureText } from "../words"

type Parameter = typeof ApiParameterSchema.Type

/** What was typed, as the API takes it: left out when nothing was. What is not a number goes as it is, and is refused. */
const valueOf = (p: Parameter, typed: string) => {
  if (typed === "") return undefined
  if (p.type === "boolean") return typed === "true"
  if (p.type === "string") return typed
  return typed.trim() === "" || Number.isNaN(Number(typed)) ? typed : Number(typed)
}

/** An answer as somebody reads it: set out when it is JSON. */
const readable = (answer: string) => {
  try {
    return JSON.stringify(JSON.parse(answer), null, 2)
  } catch {
    return answer
  }
}

const TryMessage = UiSchema.TaggedEnum({
  UpdatedValue: { name: Schema.String, value: Schema.String },
  Submitted: {},
  Answered: { text: Schema.String, ok: Schema.Boolean }
})

/** One read of a saved API, asked by hand with what is typed: whether its address, its key and its answer are right. */
export const TryOperation = Html.component({
  name: "TryOperation",
  props: Schema.Struct({ integrationId: Schema.String, tool: ApiToolSchema }),
  model: Schema.Struct({
    values: Schema.Record(Schema.String, Schema.String),
    said: Schema.NullOr(Schema.Struct({ text: Schema.String, ok: Schema.Boolean }))
  }),
  message: TryMessage
}).make({
  init: () => ({ values: {}, said: null }),
  update: {
    UpdatedValue: ($, { name, value }) => $.evolve({ values: (v) => ({ ...v, [name]: value }) }),
    Submitted: ($) => {
      const { integrationId, tool } = $.props
      const args = Object.fromEntries(tool.parameters.flatMap((p) => {
        const value = valueOf(p, $.model.values[p.name] ?? "")
        return value === undefined ? [] : [[p.name, value] as const]
      }))
      return $.evolve({ said: null }).run(
        TryIntegration.make({ id: integrationId, tool: tool.name, args }).pipe(Command.match({
          onSuccess: (tried) =>
            tried.ok
              ? TryMessage.Answered({ ok: true, text: readable(tried.answer) })
              : TryMessage.Answered({ ok: false, text: tryFailureText(tried) }),
          onFailure: (e) => TryMessage.Answered({ ok: false, text: e.message })
        }))
      )
    },
    Answered: ($, said) => $.evolve({ said: { text: said.text, ok: said.ok } })
  },
  view: (h, m) => {
    const { tool } = h.props
    const asking = h.isRunning(TryIntegration)
    return h.form.class("try").attr("aria-label", `try ${tool.name}`).on("submit", TryMessage.Submitted()).children(
      ...tool.parameters.map((p) => {
        const value = m.values[p.name] ?? ""
        const choices = p.type === "boolean" ? ["true", "false"] : p.enum
        return h.label.key(p.name).children(
          `${fieldText(p.name)}${p.required ? "" : " (optional)"}`,
          choices
            ? h.select.attr("aria-label", p.name).value(value)
              .on("change", ({ value }) => TryMessage.UpdatedValue({ name: p.name, value }))
              .children(
                h.option.key("").attr("value", "").children(p.required ? "choose" : "left out"),
                ...choices.map((c) => h.option.key(`is:${c}`).attr("value", c).children(c))
              )
            : h.input.attrs({ "aria-label": p.name, placeholder: p.description ?? p.type }).value(value)
              .on("input", ({ value }) => TryMessage.UpdatedValue({ name: p.name, value }))
        )
      }),
      h.div.class("row").children(
        h.button.class("primary").attr("type", "submit").disabled(asking).children("Ask it"),
        asking && h.span.class("muted").attr("role", "status").children("A worker is asking the API…")
      ),
      m.said !== null && (m.said.ok
        ? h.pre.attrs({ "aria-label": `answer of ${tool.name}`, tabindex: "0" }).children(m.said.text)
        : h.p.class("error").attr("role", "alert").children(m.said.text))
    )
  }
})
