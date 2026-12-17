import { JobViewSchema } from "@agent-platform/contracts"
import type { NewJob } from "@agent-platform/control-api/types"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { SaveJob, saveJob } from "../api/commands"
import { GetDefinitions } from "../api/queries"
import { Missing } from "../ui"

const OVERLAPS = ["skip", "buffer_one", "allow_all"] as const
const Overlap = Schema.Literals(OVERLAPS)
type Overlap = typeof Overlap.Type
const overlapOf = (o: string | undefined): Overlap => OVERLAPS.find((x) => x === o) ?? "skip"

const FIELD_TYPES = ["string", "number", "boolean"] as const
const FieldType = Schema.Literals(FIELD_TYPES)
const fieldTypeOf = (t: string) => FIELD_TYPES.find((x) => x === t)

const Repeat = Schema.Literals(["none", "every", "cron"])
type Repeat = typeof Repeat.Type
const repeatOf = (v: string): Repeat => v === "every" || v === "cron" ? v : "none"

const Format = Schema.Literals(["stripe", "cloudevents"])

/** The browser's timezone, which a new schedule starts from. */
const here = Intl.DateTimeFormat().resolvedOptions().timeZone

const Pair = Schema.Struct({ name: Schema.String, value: Schema.String })
type Pair = typeof Pair.Type
const pairs = (o: Readonly<Record<string, string | number | boolean>>): Array<Pair> =>
  Object.entries(o).map(([name, value]) => ({ name, value: String(value) }))

/** Every name filled in, and no two alike. */
const unique = (fields: ReadonlyArray<{ readonly name: string }>) => {
  const names = fields.map((f) => f.name.trim())
  return names.every(Boolean) && new Set(names).size === names.length
}

const at = <A>(list: ReadonlyArray<A>, index: number, change: (a: A) => A) =>
  list.map((a, i) => i === index ? change(a) : a)
const without = <A>(list: ReadonlyArray<A>, index: number) => list.filter((_, i) => i !== index)

const NewJobFormModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  agentId: Schema.String,
  inputs: Schema.Array(Pair),
  expected: Schema.Array(Pair),
  manual: Schema.Boolean,
  a2a: Schema.NullOr(Schema.Struct({
    clients: Schema.Array(Schema.String),
    input: Schema.Record(Schema.String, FieldType),
    ratePerMinute: Schema.Number,
    maxConcurrent: Schema.Number
  })),
  repeat: Repeat,
  every: Schema.String,
  cron: Schema.String,
  timezone: Schema.String,
  overlap: Overlap,
  hook: Schema.Boolean,
  format: Format,
  eventType: Schema.String,
  secret: Schema.String,
  fields: Schema.Array(Schema.Struct({ name: Schema.String, type: FieldType })),
  rate: Schema.String,
  together: Schema.String,
  error: Schema.NullOr(Schema.String)
})
type NewJobFormModel = typeof NewJobFormModel.Type

const Indexed = { index: Schema.Number, value: Schema.String }

const NewJobFormMessage = UiSchema.TaggedEnum({
  UpdatedId: { value: Schema.String },
  UpdatedName: { value: Schema.String },
  UpdatedDescription: { value: Schema.String },
  PickedAgent: { agentId: Schema.String },
  UpdatedInputName: Indexed,
  UpdatedInputValue: Indexed,
  RemovedInput: { index: Schema.Number },
  AddedInput: {},
  UpdatedExpectedName: Indexed,
  UpdatedExpectedValue: Indexed,
  RemovedExpected: { index: Schema.Number },
  AddedExpected: {},
  ToggledManual: { on: Schema.Boolean },
  ChoseRepeat: { repeat: Repeat },
  UpdatedEvery: { value: Schema.String },
  UpdatedCron: { value: Schema.String },
  UpdatedTimezone: { value: Schema.String },
  ChoseOverlap: { overlap: Overlap },
  ToggledHook: { on: Schema.Boolean },
  ChoseFormat: { format: Format },
  UpdatedEventType: { value: Schema.String },
  ChoseSecret: { value: Schema.String },
  UpdatedFieldName: Indexed,
  ChoseFieldType: { index: Schema.Number, type: FieldType },
  RemovedField: { index: Schema.Number },
  AddedField: {},
  UpdatedRate: { value: Schema.String },
  UpdatedTogether: { value: Schema.String },
  ClickedSave: {},
  SucceededSaveJob: {},
  FailedSaveJob: { reason: Schema.String },
  ClickedCancel: {}
})

const NewJobFormEvents = UiSchema.TaggedEnum({ Closed: {} })

const scheduled = (m: NewJobFormModel) =>
  m.repeat === "every" ? m.every !== "" : m.repeat === "cron" ? m.cron !== "" && m.timezone !== "" : false
const hooked = (m: NewJobFormModel) => m.hook && m.eventType !== "" && m.secret !== "" && unique(m.fields)
const complete = (m: NewJobFormModel) =>
  m.id !== "" && m.name !== "" && m.agentId !== "" && (m.manual || m.a2a !== null || scheduled(m) || hooked(m)) &&
  (!m.hook || hooked(m)) && (m.repeat === "none" || scheduled(m)) && unique(m.inputs) && unique(m.expected)

/** The job the form describes, as the control API takes it. */
const jobOf = (m: NewJobFormModel): NewJob => ({
  id: m.id,
  name: m.name,
  ...(m.description ? { description: m.description } : {}),
  agentId: m.agentId,
  input: Object.fromEntries(m.inputs.map((f) => [f.name.trim(), f.value])),
  manual: m.manual,
  // Not edited here yet: kept as it is.
  ...(m.a2a ? { a2a: m.a2a } : {}),
  ...(m.repeat === "every" ? { schedule: { every: m.every, overlap: m.overlap } } : {}),
  ...(m.repeat === "cron" ? { schedule: { cron: m.cron, timezone: m.timezone, overlap: m.overlap } } : {}),
  ...(m.hook
    ? {
      push: {
        format: m.format,
        eventType: m.eventType,
        secret: m.secret,
        input: Object.fromEntries(m.fields.map((f) => [f.name.trim(), f.type])),
        ratePerMinute: Number(m.rate),
        maxConcurrent: Number(m.together)
      }
    }
    : {}),
  ...(m.expected.length > 0
    ? { test: { expect: Object.fromEntries(m.expected.map((f) => [f.name.trim(), f.value])) } }
    : {})
})

/** A new job, or `initial` changed: saving that makes a new release, which a manager admits again. */
export const NewJobForm = Html.component({
  name: "NewJobForm",
  props: Schema.Struct({ initial: Schema.NullOr(JobViewSchema) }),
  model: NewJobFormModel,
  message: NewJobFormMessage,
  events: NewJobFormEvents,
  queries: { definitions: { query: GetDefinitions, args: () => ({}) } }
}).make({
  init: ($) => {
    const j = $.props.initial
    return {
      id: j?.id ?? "",
      name: j?.name ?? "",
      description: j?.description ?? "",
      agentId: j?.agentId ?? "",
      inputs: j ? pairs(j.input) : [{ name: "question", value: "" }],
      expected: j?.test ? pairs(j.test.expect) : [],
      manual: j?.manual ?? true,
      a2a: j?.a2a ?? null,
      repeat: j?.schedule?.cron ? "cron" : j?.schedule?.every ? "every" : "none",
      every: j?.schedule?.every ?? "",
      cron: j?.schedule?.cron ?? "",
      timezone: j?.schedule?.timezone ?? here,
      overlap: overlapOf(j?.schedule?.overlap),
      hook: j?.push !== undefined,
      format: j?.push?.format ?? "stripe",
      eventType: j?.push?.eventType ?? "",
      secret: j?.push?.secret ?? "",
      fields: j?.push ? Object.entries(j.push.input).map(([name, type]) => ({ name, type })) : [],
      rate: String(j?.push?.ratePerMinute ?? 60),
      together: String(j?.push?.maxConcurrent ?? 5),
      error: null
    }
  },
  update: {
    UpdatedId: ($, { value }) => $.evolve({ id: value }),
    UpdatedName: ($, { value }) => $.evolve({ name: value }),
    UpdatedDescription: ($, { value }) => $.evolve({ description: value }),
    PickedAgent: ($, { agentId }) => {
      const definitions = $.queries.definitions
      // What a person wants is said when they start a chat, so there is nothing to fill in here.
      const chats = AsyncResult.isSuccess(definitions) &&
        definitions.value.agents.some((a) => a.id === agentId && a.spec.conversation === true)
      if (!chats) return $.evolve({ agentId })
      return $.evolve({
        agentId,
        inputs: (inputs) => inputs.every((f) => !f.value) ? [] : inputs,
        repeat: "none",
        hook: false
      })
    },
    UpdatedInputName: ($, { index, value }) =>
      $.evolve({ inputs: (l) => at(l, index, (f) => ({ ...f, name: value })) }),
    UpdatedInputValue: ($, { index, value }) => $.evolve({ inputs: (l) => at(l, index, (f) => ({ ...f, value })) }),
    RemovedInput: ($, { index }) => $.evolve({ inputs: (l) => without(l, index) }),
    AddedInput: ($) => $.evolve({ inputs: (l) => [...l, { name: "", value: "" }] }),
    UpdatedExpectedName: ($, { index, value }) =>
      $.evolve({ expected: (l) => at(l, index, (f) => ({ ...f, name: value })) }),
    UpdatedExpectedValue: ($, { index, value }) =>
      $.evolve({ expected: (l) => at(l, index, (f) => ({ ...f, value })) }),
    RemovedExpected: ($, { index }) => $.evolve({ expected: (l) => without(l, index) }),
    AddedExpected: ($) => $.evolve({ expected: (l) => [...l, { name: "", value: "" }] }),
    ToggledManual: ($, { on }) => $.evolve({ manual: on }),
    ChoseRepeat: ($, { repeat }) => $.evolve({ repeat }),
    UpdatedEvery: ($, { value }) => $.evolve({ every: value }),
    UpdatedCron: ($, { value }) => $.evolve({ cron: value }),
    UpdatedTimezone: ($, { value }) => $.evolve({ timezone: value }),
    ChoseOverlap: ($, { overlap }) => $.evolve({ overlap }),
    ToggledHook: ($, { on }) => $.evolve({ hook: on }),
    ChoseFormat: ($, { format }) => $.evolve({ format }),
    UpdatedEventType: ($, { value }) => $.evolve({ eventType: value }),
    ChoseSecret: ($, { value }) => $.evolve({ secret: value }),
    UpdatedFieldName: ($, { index, value }) =>
      $.evolve({ fields: (l) => at(l, index, (f) => ({ ...f, name: value })) }),
    ChoseFieldType: ($, { index, type }) => $.evolve({ fields: (l) => at(l, index, (f) => ({ ...f, type })) }),
    RemovedField: ($, { index }) => $.evolve({ fields: (l) => without(l, index) }),
    AddedField: ($) => $.evolve({ fields: (l) => [...l, { name: "", type: "string" as const }] }),
    UpdatedRate: ($, { value }) => $.evolve({ rate: value }),
    UpdatedTogether: ($, { value }) => $.evolve({ together: value }),
    ClickedSave: ($) =>
      !complete($.model) ? $.model : $.evolve({ error: null }).run(
        saveJob(jobOf($.model), $.props.initial !== null).pipe(Command.match({
          onSuccess: () => NewJobFormMessage.SucceededSaveJob(),
          onFailure: (e) => NewJobFormMessage.FailedSaveJob({ reason: e.message })
        }))
      ),
    SucceededSaveJob: ($) => $.emit(NewJobFormEvents.Closed()),
    FailedSaveJob: ($, { reason }) => $.evolve({ error: reason }),
    ClickedCancel: ($) => $.emit(NewJobFormEvents.Closed())
  },
  view: (h, m) => {
    const initial = h.props.initial
    const definitions = AsyncResult.isSuccess(h.queries.definitions) ? h.queries.definitions.value : undefined
    const talks = definitions?.agents.some((a) => a.id === m.agentId && a.spec.conversation === true) === true
    const button = (text: string, message: typeof NewJobFormMessage.Type) =>
      h.button.attr("type", "button").on("click", message).children(text)
    return h.div.class("card").attr("aria-label", initial ? `edit job ${initial.id}` : "new job").children(
      initial !== null && h.p.class("muted").children(
        "Saving makes a new release: the job leaves the catalog, and its schedule stops, until a manager admits it again."
      ),
      h.label(
        "Id ",
        h.input.attr("placeholder", "daily-stock").value(m.id).disabled(initial !== null)
          .on("input", ({ value }) => NewJobFormMessage.UpdatedId({ value }))
      ),
      h.label("Name ", h.input.value(m.name).on("input", ({ value }) => NewJobFormMessage.UpdatedName({ value }))),
      h.label(
        "Description ",
        h.input.value(m.description).on("input", ({ value }) => NewJobFormMessage.UpdatedDescription({ value }))
      ),
      h.label(
        "Agent ",
        h.select.value(m.agentId).on("change", ({ value }) => NewJobFormMessage.PickedAgent({ agentId: value }))
          .children(
            h.option.key("").attr("value", "").children("choose"),
            ...(definitions?.agentIds ?? []).map((a) => h.option.key(a).attr("value", a).children(a))
          )
      ),
      h.fieldset(
        h.legend("What every run is given"),
        talks && h.p.class("muted").children(
          "This agent talks with a person: whoever starts it from Chat says what they want. Inputs here are optional."
        ),
        ...m.inputs.map((f, i) =>
          h.div.key(String(i)).class("row").children(
            h.input.attr("aria-label", `input ${i + 1} name`).value(f.name)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedInputName({ index: i, value })),
            h.input.attr("aria-label", `input ${i + 1} value`).class("grow").value(f.value)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedInputValue({ index: i, value })),
            button("Remove", NewJobFormMessage.RemovedInput({ index: i }))
          )
        ),
        button("Add input", NewJobFormMessage.AddedInput())
      ),
      h.fieldset(
        h.legend("Test: what the answer should hold (optional)"),
        ...m.expected.map((f, i) =>
          h.div.key(String(i)).class("row").children(
            h.input.attrs({ "aria-label": `expected ${i + 1} name`, placeholder: "answer field" }).value(f.name)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedExpectedName({ index: i, value })),
            h.input.attr("aria-label", `expected ${i + 1} value`).class("grow").value(f.value)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedExpectedValue({ index: i, value })),
            button("Remove", NewJobFormMessage.RemovedExpected({ index: i }))
          )
        ),
        button("Add expected field", NewJobFormMessage.AddedExpected())
      ),
      h.label(
        h.input.attr("type", "checkbox").checked(m.manual)
          .on("change", ({ checked }) => NewJobFormMessage.ToggledManual({ on: checked })),
        " Can be started by hand"
      ),
      !talks && h.label(
        "Repeat ",
        h.select.value(m.repeat).on("change", ({ value }) => NewJobFormMessage.ChoseRepeat({ repeat: repeatOf(value) }))
          .children(
            h.option.key("none").attr("value", "none").children("never"),
            h.option.key("every").attr("value", "every").children("every so often"),
            h.option.key("cron").attr("value", "cron").children("at set times (cron)")
          )
      ),
      m.repeat === "every" && h.label(
        "Every ",
        h.input.attr("placeholder", "1h, 1d").value(m.every)
          .on("input", ({ value }) => NewJobFormMessage.UpdatedEvery({ value }))
      ),
      m.repeat === "cron" && h.div.class("row").children(
        h.label(
          "At ",
          h.input.attrs({ placeholder: "0 9 * * 1-5", "aria-label": "cron line" }).value(m.cron)
            .on("input", ({ value }) => NewJobFormMessage.UpdatedCron({ value }))
        ),
        h.label(
          "in ",
          h.input.attr("aria-label", "timezone").value(m.timezone)
            .on("input", ({ value }) => NewJobFormMessage.UpdatedTimezone({ value }))
        ),
        h.span.class("muted").children("minute hour day month weekday, for example 0 9 * * 1-5: weekdays at 9")
      ),
      m.repeat !== "none" && h.label(
        "If the last run is still going ",
        h.select.value(m.overlap)
          .on("change", ({ value }) => NewJobFormMessage.ChoseOverlap({ overlap: overlapOf(value) }))
          .children(
            h.option.key("skip").attr("value", "skip").children("skip this one"),
            h.option.key("buffer_one").attr("value", "buffer_one").children("start one afterwards"),
            h.option.key("allow_all").attr("value", "allow_all").children("run them together")
          )
      ),
      !talks && h.label(
        h.input.attr("type", "checkbox").checked(m.hook)
          .on("change", ({ checked }) => NewJobFormMessage.ToggledHook({ on: checked })),
        " Started by a webhook"
      ),
      m.hook && h.fieldset.attr("aria-label", "webhook").children(
        h.legend("Webhook"),
        h.p.class("muted").children(
          "Events go to ",
          h.code(`POST /hooks/${m.id || "<id>"}`),
          " on the webhook port (8788 unless changed), once a manager admits the job. Every write in such a run waits "
            + "for a person."
        ),
        h.label(
          "Sent by ",
          h.select.value(m.format)
            .on(
              "change",
              ({ value }) => NewJobFormMessage.ChoseFormat({ format: value === "stripe" ? "stripe" : "cloudevents" })
            )
            .children(
              h.option.key("stripe").attr("value", "stripe").children("Stripe (Stripe-Signature)"),
              h.option.key("cloudevents").attr("value", "cloudevents").children("another system (signed CloudEvents)")
            )
        ),
        h.label(
          "Event type ",
          h.input
            .attr("placeholder", m.format === "stripe" ? "checkout.session.completed" : "com.example.ticket.created")
            .value(m.eventType)
            .on("input", ({ value }) => NewJobFormMessage.UpdatedEventType({ value }))
        ),
        h.label(
          "Checked with the secret ",
          h.select.value(m.secret).on("change", ({ value }) => NewJobFormMessage.ChoseSecret({ value })).children(
            h.option.key("").attr("value", "").children("choose"),
            ...(definitions?.hookSecrets ?? []).map((s) => h.option.key(s).attr("value", s).children(s))
          )
        ),
        definitions?.hookSecrets.length === 0 && h.p.class("muted").children(
          "This tenant has no webhook secrets: they are listed in scopes.json (hookSecrets)."
        ),
        h.p.class("muted").children(
          `Fields the run is given, from ${m.format === "stripe" ? "the event's data.object" : "the event's data"}. `
            + "Anything else in the event is dropped, and an event without one of them is refused."
        ),
        ...m.fields.map((f, i) =>
          h.div.key(String(i)).class("row").children(
            h.input.attr("aria-label", `event field ${i + 1} name`).value(f.name)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedFieldName({ index: i, value })),
            h.select.attr("aria-label", `event field ${i + 1} type`).value(f.type)
              .on("change", ({ value }) => {
                const type = fieldTypeOf(value)
                return type === undefined ? undefined : NewJobFormMessage.ChoseFieldType({ index: i, type })
              })
              .children(FIELD_TYPES.map((t) => h.option.key(t).attr("value", t).children(t))),
            button("Remove", NewJobFormMessage.RemovedField({ index: i }))
          )
        ),
        button("Add event field", NewJobFormMessage.AddedField()),
        h.div.class("row").children(
          h.label(
            "At most ",
            h.input.attr("aria-label", "events a minute").value(m.rate)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedRate({ value })),
            " events a minute"
          ),
          h.label(
            "and ",
            h.input.attr("aria-label", "runs at once").value(m.together)
              .on("input", ({ value }) => NewJobFormMessage.UpdatedTogether({ value })),
            " runs at once"
          )
        )
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      h.div.class("row", "wrapping").children(
        h.button.class("primary").attr("type", "button").disabled(!complete(m) || h.isRunning(SaveJob))
          .on("click", NewJobFormMessage.ClickedSave())
          .children(initial ? "Save changes" : "Save job"),
        button("Cancel", NewJobFormMessage.ClickedCancel()),
        Missing(h, [
          !m.id && "an id",
          !m.name && "a name",
          !m.agentId && "an agent",
          !m.manual && m.repeat === "none" && !m.hook && "a way to start it (by hand, a schedule or a webhook)",
          m.repeat === "every" && m.every === "" && "how often it repeats",
          m.repeat === "cron" && m.cron === "" && "a cron line",
          m.repeat === "cron" && m.timezone === "" && "a timezone",
          m.hook && m.eventType === "" && "the event type",
          m.hook && m.secret === "" && "the webhook's secret",
          m.hook && !unique(m.fields) && "a different name for each event field",
          !unique(m.inputs) && "a different name for each input",
          !unique(m.expected) && "a different name for each expected field"
        ])
      )
    )
  }
})
