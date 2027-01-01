import type { AgentSpecData } from "@agent-platform/contracts"
import {
  AgentSpecDataSchema,
  DefinitionsViewSchema,
  SkillViewSchema,
  ToolChoiceSchema
} from "@agent-platform/contracts"
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { SaveAgent } from "../../api/commands"
import { DEFAULT_INSTRUCTIONS, DEFAULT_MODEL, freeId, slug } from "../../forms"
import { aria, Missing } from "../../ui"
import { at, failedWith, without } from "./helpers"

// ---- Making or changing an agent ----

const FieldType = Schema.Literals(["string", "number", "boolean"])
const fieldTypeOf = (v: string) => v === "string" || v === "number" || v === "boolean" ? v : undefined
const Field = Schema.Struct({ name: Schema.String, type: FieldType, description: Schema.String })
type Field = typeof Field.Type

export const PeersSchema = DefinitionsViewSchema.fields.peers
const ONE_HOUR = 3_600_000

/** Where a tool comes from, in the words of the console's pages. */
const SOURCE = { api: "API", database: "database", catalog: "catalog server" } as const

const fieldsOf = (spec: AgentSpecData): Array<Field> =>
  Object.entries(spec.output).map(([name, f]) => ({ name, type: f.type, description: f.description }))

const AgentFormModel = Schema.Struct({
  id: Schema.String,
  ownId: Schema.Boolean,
  name: Schema.String,
  description: Schema.String,
  instructions: Schema.String,
  chosen: Schema.Array(Schema.String),
  team: Schema.Array(Schema.String),
  peers: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  fields: Schema.Array(Field),
  provider: Schema.String,
  model: Schema.String,
  maxSteps: Schema.String,
  riskTier: Schema.String,
  conversation: Schema.Boolean,
  error: Schema.NullOr(Schema.String)
})
type AgentFormModel = typeof AgentFormModel.Type

const AgentFormMessage = UiSchema.TaggedEnum({
  UpdatedId: { value: Schema.String },
  UpdatedName: { value: Schema.String },
  UpdatedDescription: { value: Schema.String },
  UpdatedInstructions: { value: Schema.String },
  ToggledConversation: { on: Schema.Boolean },
  ToggledTool: { tool: Schema.String, on: Schema.Boolean },
  ToggledMember: { agent: Schema.String, on: Schema.Boolean },
  ToggledPeer: { peer: Schema.String, on: Schema.Boolean },
  ToggledSkill: { skill: Schema.String, on: Schema.Boolean },
  UpdatedFieldName: { index: Schema.Number, value: Schema.String },
  ChoseFieldType: { index: Schema.Number, type: FieldType },
  UpdatedFieldDescription: { index: Schema.Number, value: Schema.String },
  RemovedField: { index: Schema.Number },
  AddedField: {},
  ChoseProvider: { value: Schema.String },
  UpdatedModel: { value: Schema.String },
  UpdatedMaxSteps: { value: Schema.String },
  ChoseRiskTier: { value: Schema.String },
  ClickedSave: {},
  SucceededSaveAgent: {},
  Failed: { reason: Schema.String },
  ClickedCancel: {}
})
const AgentFormEvents = UiSchema.TaggedEnum({ Closed: {} })

const namedOf = (m: AgentFormModel) => m.fields.map((f) => f.name.trim())
const completeOf = (m: AgentFormModel) => {
  const named = namedOf(m)
  return m.id !== "" && m.name !== "" && m.instructions !== "" && m.provider !== "" &&
    m.model !== "" && named.every(Boolean) && new Set(named).size === named.length && Number(m.maxSteps) >= 1
}

/** The spec the form describes. What the form does not show is kept as it was: a token budget, an enum on a field. */
const specOf = (m: AgentFormModel, initial: AgentSpecData | null): AgentSpecData => {
  const { conversation: _, team: __, skills: ___, peers: ____, ...kept } = initial ?? {}
  return {
    ...kept,
    id: m.id,
    name: m.name,
    description: m.description,
    riskTier: m.riskTier,
    instructions: m.instructions,
    ...(m.conversation ? { conversation: true } : {}),
    tools: m.chosen,
    ...(m.team.length > 0 ? { team: m.team } : {}),
    ...(m.peers.length > 0 ? { peers: m.peers } : {}),
    ...(m.skills.length > 0 ? { skills: m.skills } : {}),
    output: Object.fromEntries(
      m.fields.map((
        f
      ) => [f.name.trim(), { ...initial?.output[f.name.trim()], type: f.type, description: f.description }])
    ),
    limits: { approvalTimeoutMs: ONE_HOUR, ...initial?.limits, maxSteps: Number(m.maxSteps) },
    model: { ...initial?.model, provider: m.provider, id: m.model }
  }
}

/** "Assistant", or with the first number whose id is free. */
const freeName = (name: string, taken: ReadonlyArray<string>) => {
  const n = freeId(slug(name), taken).slice(slug(name).length + 1)
  return n === "" ? name : `${name} ${n}`
}

/** The model of the agent saved last that names its provider: what this tenant is likely to use again. */
export const suggestedModel = (
  agents: ReadonlyArray<
    { readonly spec: AgentSpecData; readonly createdAt: string; readonly updatedAt?: string | undefined }
  >
) => {
  const saved = (a: { readonly createdAt: string; readonly updatedAt?: string | undefined }) =>
    a.updatedAt ?? a.createdAt
  const last = [...agents].sort((a, b) => saved(a).localeCompare(saved(b)))
    .map((a) => a.spec.model).filter((m) => m.provider !== undefined).at(-1)
  return last?.provider === undefined ? DEFAULT_MODEL : { provider: last.provider, id: last.id }
}

/** Who could be in a team: not one that leads one, asks peers, or talks with a person. */
export const membersOf = (agents: ReadonlyArray<{ readonly spec: AgentSpecData }>) =>
  agents.map((a) => a.spec).filter((s) => !s.team && !s.peers && !s.conversation)

/** A new agent, or `initial` changed: saving that makes a new version, and whatever admitted the old one is stale. */
export const AgentForm = Html.component({
  name: "AgentForm",
  props: Schema.Struct({
    tools: Schema.Array(ToolChoiceSchema),
    /** The agents made here that could be in this one's team. */
    members: Schema.Array(AgentSpecDataSchema),
    skills: Schema.Array(SkillViewSchema),
    peers: PeersSchema,
    initial: Schema.NullOr(AgentSpecDataSchema),
    /** For a new one: the ids agents have, and the model the last one made here uses. */
    taken: Schema.Array(Schema.String),
    suggested: Schema.Struct({ provider: Schema.String, id: Schema.String })
  }),
  model: AgentFormModel,
  message: AgentFormMessage,
  events: AgentFormEvents
}).make({
  init: ($) => {
    const s = $.props.initial
    const name = freeName("Assistant", $.props.taken)
    return {
      id: s?.id ?? slug(name),
      // Until a person writes the id themselves, it follows the name.
      ownId: s !== null,
      name: s?.name ?? name,
      description: s?.description ?? "Answers questions using its tools",
      instructions: s?.instructions ?? DEFAULT_INSTRUCTIONS,
      chosen: s ? [...s.tools] : [],
      team: [...(s?.team ?? [])],
      peers: [...(s?.peers ?? [])],
      skills: [...(s?.skills ?? [])],
      fields: s ? fieldsOf(s) : [{ name: "answer", type: "string", description: "The answer" }],
      provider: s ? s.model.provider ?? "" : $.props.suggested.provider,
      model: s?.model.id ?? $.props.suggested.id,
      maxSteps: String(s?.limits.maxSteps ?? 6),
      riskTier: s?.riskTier ?? "standard",
      conversation: s?.conversation === true,
      error: null
    }
  },
  update: {
    UpdatedId: ($, { value }) => $.evolve({ id: value, ownId: true }),
    UpdatedName: ($, { value }) =>
      $.model.ownId
        ? $.evolve({ name: value })
        : $.evolve({ name: value, id: freeId(slug(value), $.props.taken) }),
    UpdatedDescription: ($, { value }) => $.evolve({ description: value }),
    UpdatedInstructions: ($, { value }) => $.evolve({ instructions: value }),
    // Each question to the person is a step too.
    ToggledConversation: ($, { on }) => $.evolve({ conversation: on, maxSteps: (s) => on && s === "6" ? "20" : s }),
    ToggledTool: ($, { on, tool }) =>
      $.evolve({ chosen: (c) => on ? [...c.filter((x) => x !== tool), tool] : c.filter((x) => x !== tool) }),
    ToggledMember: ($, { agent, on }) =>
      $.evolve({ team: (t) => on ? [...t.filter((x) => x !== agent), agent] : t.filter((x) => x !== agent) }),
    ToggledPeer: ($, { on, peer }) =>
      $.evolve({ peers: (l) => on ? [...l.filter((x) => x !== peer), peer] : l.filter((x) => x !== peer) }),
    ToggledSkill: ($, { on, skill }) =>
      $.evolve({ skills: (l) => on ? [...l.filter((x) => x !== skill), skill] : l.filter((x) => x !== skill) }),
    UpdatedFieldName: ($, { index, value }) =>
      $.evolve({ fields: (l) => at(l, index, (f) => ({ ...f, name: value })) }),
    ChoseFieldType: ($, { index, type }) => $.evolve({ fields: (l) => at(l, index, (f) => ({ ...f, type })) }),
    UpdatedFieldDescription: ($, { index, value }) =>
      $.evolve({ fields: (l) => at(l, index, (f) => ({ ...f, description: value })) }),
    RemovedField: ($, { index }) => $.evolve({ fields: (l) => without(l, index) }),
    AddedField: ($) => $.evolve({ fields: (l) => [...l, { name: "", type: "string" as const, description: "" }] }),
    ChoseProvider: ($, { value }) => $.evolve({ provider: value }),
    UpdatedModel: ($, { value }) => $.evolve({ model: value }),
    UpdatedMaxSteps: ($, { value }) => $.evolve({ maxSteps: value }),
    ChoseRiskTier: ($, { value }) => $.evolve({ riskTier: value }),
    ClickedSave: ($) =>
      !completeOf($.model) ? $.model : $.evolve({ error: null }).run(
        SaveAgent.make({ spec: specOf($.model, $.props.initial), existing: $.props.initial !== null }).pipe(
          Command.match({
            onSuccess: () => AgentFormMessage.SucceededSaveAgent(),
            onFailure: failedWith(AgentFormMessage.Failed)
          })
        )
      ),
    SucceededSaveAgent: ($) => $.emit(AgentFormEvents.Closed()),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    ClickedCancel: ($) => $.emit(AgentFormEvents.Closed())
  },
  view: (h, m) => {
    const { initial, members, tools } = h.props
    const named = namedOf(m)
    const option = (value: string, text = value) => h.option.key(value).attr("value", value).children(text)
    return h.div.class("card").attr("aria-label", initial ? `edit agent ${initial.id}` : "new agent").children(
      initial !== null && h.p.class("muted").children(
        "Saving makes a new version. A job that uses this agent leaves the catalog until a manager admits it again."
      ),
      h.label(
        "Id ",
        h.input.attr("placeholder", "stock-helper").value(m.id).disabled(initial !== null)
          .on("input", ({ value }) => AgentFormMessage.UpdatedId({ value }))
      ),
      h.label("Name ", h.input.value(m.name).on("input", ({ value }) => AgentFormMessage.UpdatedName({ value }))),
      h.label(
        "Description ",
        h.input.value(m.description).on("input", ({ value }) => AgentFormMessage.UpdatedDescription({ value }))
      ),
      h.label(
        "Instructions",
        h.textarea.attr("rows", "6").value(m.instructions)
          .on("input", ({ value }) => AgentFormMessage.UpdatedInstructions({ value }))
      ),
      h.label(
        h.input.attr("type", "checkbox").checked(m.conversation)
          .on("change", ({ checked }) => AgentFormMessage.ToggledConversation({ on: checked })),
        " It talks with a person: started with a message in Chat, it may ask for more"
      ),
      h.fieldset.class("choices").children(
        h.legend("Tools"),
        tools.length === 0 && h.p.class("muted").children(
          "No tools yet: add an API under APIs, or install a server from the Catalog."
        ),
        ...tools.map((t) =>
          h.label.key(t.name).children(
            h.input.attr("type", "checkbox").checked(m.chosen.includes(t.name))
              .on("change", ({ checked }) => AgentFormMessage.ToggledTool({ tool: t.name, on: checked })),
            ` ${t.name} `,
            h.span.class("muted").children(
              `${t.description} (${SOURCE[t.source]} ${t.sourceId}, ${t.classification}${
                t.writes ? ", changes something" : ""
              })`
            )
          )
        )
      ),
      h.fieldset.class("choices").children(
        h.legend("Skills"),
        h.p.class("muted").children(
          h.props.skills.length === 0
            ? "No skills yet: write one under Skills."
            : "Choose up to 10. The agent sees when each is for, and reads one when it needs it."
        ),
        // Chosen and gone from the tenant: listed so it can be taken out, or the agent could not be saved again.
        ...[
          ...h.props.skills,
          ...m.skills.filter((id) => !h.props.skills.some((s) => s.id === id)).map((id) => ({
            id,
            description: "not one of the tenant's skills any more: untick it to save"
          }))
        ].map((s) =>
          h.label.key(s.id).children(
            h.input.attr("type", "checkbox").checked(m.skills.includes(s.id))
              .disabled(!m.skills.includes(s.id) && m.skills.length >= 10)
              .on("change", ({ checked }) => AgentFormMessage.ToggledSkill({ skill: s.id, on: checked })),
            ` ${s.id} `,
            h.span.class("muted").children(s.description)
          )
        )
      ),
      h.fieldset.class("choices").children(
        h.legend("Team"),
        h.p.class("muted").children(
          members.length === 0
            ? "Agents made here that have no team and do not talk with a person can be in a team. There are none yet."
            : "Choose up to 5 to make this agent their lead: it hands them tasks, several at a time, and they work "
              + "with their own tools and approvals."
        ),
        ...members.map((a) =>
          h.label.key(a.id).children(
            h.input.attr("type", "checkbox").checked(m.team.includes(a.id))
              .disabled(!m.team.includes(a.id) && m.team.length + m.peers.length >= 5)
              .on("change", ({ checked }) => AgentFormMessage.ToggledMember({ agent: a.id, on: checked })),
            ` ${a.id} `,
            h.span.class("muted").children(a.description)
          )
        )
      ),
      (h.props.peers.length > 0 || m.peers.length > 0) && h.fieldset.class("choices").children(
        h.legend("Remote agents"),
        h.p.class("muted").children(
          "Agents on other platforms. It may hand them tasks as it does a team, 5 of both in all. What it writes in a task "
            + "leaves this platform."
        ),
        ...[
          ...h.props.peers,
          ...m.peers.filter((id) => !h.props.peers.some((p) => p.id === id)).map((id) => ({
            id,
            description: "not one of the tenant's remote agents any more: untick it to save",
            host: "",
            classification: ""
          }))
        ].map((p) =>
          h.label.key(p.id).children(
            h.input.attr("type", "checkbox").checked(m.peers.includes(p.id))
              .disabled(!m.peers.includes(p.id) && m.team.length + m.peers.length >= 5)
              .on("change", ({ checked }) => AgentFormMessage.ToggledPeer({ peer: p.id, on: checked })),
            ` ${p.id} `,
            h.span.class("muted").children(
              p.host ? `${p.description} (${p.host}, may be sent ${p.classification} content)` : p.description
            )
          )
        )
      ),
      h.fieldset(
        h.legend("What it must answer"),
        ...m.fields.map((f, i) =>
          h.div.key(String(i)).class("row").children(
            h.input.attr("aria-label", `field ${i + 1} name`).value(f.name)
              .on("input", ({ value }) => AgentFormMessage.UpdatedFieldName({ index: i, value })),
            h.select.attr("aria-label", `field ${i + 1} type`).value(f.type)
              .on("change", ({ value }) => {
                const type = fieldTypeOf(value)
                return type === undefined ? undefined : AgentFormMessage.ChoseFieldType({ index: i, type })
              })
              .children(option("string"), option("number"), option("boolean")),
            h.input.attr("aria-label", `field ${i + 1} description`).value(f.description)
              .on("input", ({ value }) => AgentFormMessage.UpdatedFieldDescription({ index: i, value })),
            m.fields.length > 1 && h.button.attr("type", "button")
              .on("click", AgentFormMessage.RemovedField({ index: i })).children("Remove")
          )
        ),
        h.button.attr("type", "button").on("click", AgentFormMessage.AddedField()).children("Add field")
      ),
      h.label(
        "Model provider ",
        h.select.value(m.provider).on("change", ({ value }) => AgentFormMessage.ChoseProvider({ value })).children(
          option("", "choose"),
          option("ollama"),
          option("anthropic"),
          option("openai")
        )
      ),
      h.label(
        "Model ",
        h.input.attr("placeholder", "qwen3.8:27b-mlx").value(m.model)
          .on("input", ({ value }) => AgentFormMessage.UpdatedModel({ value }))
      ),
      h.label(
        "Most steps ",
        h.input.attrs({ type: "number", min: "1", max: "25" }).value(m.maxSteps)
          .on("input", ({ value }) => AgentFormMessage.UpdatedMaxSteps({ value }))
      ),
      h.label(
        "Risk tier ",
        h.select.value(m.riskTier).on("change", ({ value }) => AgentFormMessage.ChoseRiskTier({ value })).children(
          option("standard"),
          option("low_trust", "low_trust (never sees restricted data)")
        )
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      h.div.class("row", "wrapping").children(
        h.button.class("primary").attr("type", "button").disabled(!completeOf(m) || h.isRunning(SaveAgent))
          .on("click", AgentFormMessage.ClickedSave()).children(initial ? "Save changes" : "Save agent"),
        h.button.attr("type", "button").on("click", AgentFormMessage.ClickedCancel()).children("Cancel"),
        Missing(h, [
          !m.id && "an id",
          !m.name && "a name",
          !m.instructions && "instructions",
          !m.provider && "a model provider",
          !m.model && "a model",
          !(Number(m.maxSteps) >= 1) && "at least one step",
          !named.every(Boolean) && "a name for each answer field",
          named.every(Boolean) && new Set(named).size !== named.length && "different answer field names"
        ])
      )
    )
  }
})
