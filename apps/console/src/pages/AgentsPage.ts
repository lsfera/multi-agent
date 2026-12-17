import {
  AgentSpecDataSchema,
  AgentTestViewSchema,
  DefinitionsViewSchema,
  SavedAgentSchema,
  SkillViewSchema,
  ToolChoiceSchema
} from "@agent-platform/contracts"
import type { AgentSpecData } from "@agent-platform/control-api/types"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DeleteAgent, DeleteTest, RunTests, SaveAgent, TryAgent } from "../api/commands"
import { GetAgentTests, GetDefinitions } from "../api/queries"
import { DEFAULT_INSTRUCTIONS, DEFAULT_MODEL, DEFAULT_QUESTION, FIRST_MESSAGE, freeId, slug } from "../forms"
import { openRun, runHref } from "../routes"
import { short } from "../short"
import { aria, Badge, ConfirmButton, failureText, Loading, Missing, Problem, RunLink } from "../ui"

const Pair = Schema.Struct({ name: Schema.String, value: Schema.String })
const at = <A>(list: ReadonlyArray<A>, index: number, change: (a: A) => A) =>
  list.map((a, i) => i === index ? change(a) : a)
const without = <A>(list: ReadonlyArray<A>, index: number) => list.filter((_, i) => i !== index)
const failedWith = <M>(make: (args: { readonly reason: string }) => M) => (e: { readonly message: string }) =>
  make({ reason: e.message })

// ---- Tests kept from the agent's runs ----

/** A live model does not answer the same way every time, so each test runs this many times. */
const TIMES = 3
const MATCH_TEXT = { equals: "is", same_items: "has the items", contains: "contains" } as const

type Test = typeof AgentTestViewSchema.Type
const checks = (t: Test) =>
  Object.entries(t.expect).map(([field, { match, value }]) => `${field} ${MATCH_TEXT[match]} ${value}`).join("; ")

const TestRowMessage = UiSchema.TaggedEnum({
  ClickedRun: {},
  ConfirmedRemove: {},
  Failed: { reason: Schema.String }
})
const TestRowEvents = UiSchema.TaggedEnum({ AskedToRun: {} })

/** One test: what it checks, what it answers from, and how its latest runs went. */
const TestRow = Html.component({
  name: "TestRow",
  props: Schema.Struct({
    agentId: Schema.String,
    test: AgentTestViewSchema,
    canRun: Schema.Boolean,
    canWrite: Schema.Boolean
  }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: TestRowMessage,
  events: TestRowEvents
}).make({
  init: () => ({ error: null }),
  update: {
    ClickedRun: ($) => $.emit(TestRowEvents.AskedToRun()),
    ConfirmedRemove: ($) =>
      $.evolve({ error: null }).run(
        DeleteTest.make({ agentId: $.props.agentId, testId: $.props.test.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: failedWith(TestRowMessage.Failed)
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const t = h.props.test
    const r = t.results
    const done = r.passed + r.failed
    const problems = [...new Set(r.latest.flatMap((x) => x.problems ?? []))]
    return h.div.class("test").attr("aria-label", `test ${t.id}`).children(
      h.div(
        h.strong(t.name),
        " ",
        h.span.class("muted").children(t.id),
        " ",
        done > 0 && Badge(h, r.failed === 0 ? "pass" : "fail"),
        " ",
        h.span.class("muted").children(
          (done === 0 && r.running === 0 ? "not run yet" : `passed ${r.passed} of ${done}`) +
            (r.running > 0 ? ` · ${r.running} running` : "")
        )
      ),
      h.div.class("muted").children(
        `Checks ${t.ends.of === "write" ? `what it would send to ${t.ends.tool}` : "the answer"}: ${
          checks(t)
        } · answers `
          + `from ${t.calls} tool ${t.calls === 1 ? "call" : "calls"}${
            t.replies > 0 ? ` and ${t.replies} ${t.replies === 1 ? "reply" : "replies"}` : ""
          } · kept by ${t.createdBy} from `,
        RunLink(h, t.fromRun)
      ),
      ...problems.map((p) => h.div.key(p).class("error").children(p)),
      r.latest.length > 0 && h.div.class("muted").children(
        "Latest: ",
        ...r.latest.map((x) =>
          h.a.key(x.runId).class("latest").attrs({ href: runHref(x.runId), title: x.runId }).children(x.result)
        )
      ),
      h.div.class("row").children(
        h.props.canRun && h.button.attr("type", "button").on("click", TestRowMessage.ClickedRun())
          .children(`Run ${TIMES} times`),
        h.props.canWrite && ConfirmButton(h, {
          key: "remove",
          props: { label: "Remove", confirm: "Click again to remove this test", busy: h.isRunning(DeleteTest) },
          onEmit: { Confirmed: () => TestRowMessage.ConfirmedRemove() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

const AgentTestsMessage = UiSchema.TaggedEnum({
  ClickedRunAll: {},
  AskedToRun: { testId: Schema.String },
  SucceededRunTests: { started: Schema.Number },
  Failed: { reason: Schema.String }
})

/** An agent's tests, kept from its runs, and how they went against the version the worker serves. */
const AgentTests = Html.component({
  name: "AgentTests",
  props: Schema.Struct({ agentId: Schema.String }),
  model: Schema.Struct({ message: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String) }),
  message: AgentTestsMessage,
  queries: { view: { query: GetAgentTests, args: ($) => ({ agentId: $.props.agentId }) } }
}).make({
  init: () => ({ message: null, error: null }),
  update: (() => {
    const run = (agentId: string, tests?: ReadonlyArray<string>) =>
      RunTests.make({ agentId, ...(tests ? { tests } : {}), times: TIMES }).pipe(Command.match({
        onSuccess: ({ runIds }) => AgentTestsMessage.SucceededRunTests({ started: runIds.length }),
        onFailure: failedWith(AgentTestsMessage.Failed)
      }))
    return {
      ClickedRunAll: ($) => $.run(run($.props.agentId)),
      AskedToRun: ($, { testId }) => $.run(run($.props.agentId, [testId])),
      SucceededRunTests: ($, { started }) => $.evolve({ message: `Started ${started} test runs.`, error: null }),
      Failed: ($, { reason }) => $.evolve({ error: reason })
    }
  })(),
  view: (h, m) => {
    const { agentId } = h.props
    const result = h.queries.view
    const v = AsyncResult.isSuccess(result) ? result.value : undefined
    return h.div.class("card").attr("aria-label", `tests of ${agentId}`).children(
      h.h4("Tests"),
      AsyncResult.isFailure(result) && Problem(h, failureText(result)),
      AsyncResult.isInitial(result) && Loading(h),
      v !== undefined && v.tests.length === 0 && h.p.class("muted").children(
        "No tests yet. Open a run of this agent that answered, or a trial that stopped at a write, and keep it as a "
          + "test."
      ),
      v !== undefined && v.tests.length > 0 && v.version === undefined &&
        h.p.class("muted").children("No worker serves this agent, so its tests cannot run."),
      v?.version !== undefined && v.tests.length > 0 && h.p.class("muted").children(
        `Results are for version ${short(v.version)}, the one the worker serves. Each test answers from its recording: `
          + "the model is live, nothing is sent to any system."
      ),
      ...(v?.tests ?? []).map((test) =>
        TestRow(h, {
          key: `test:${test.id}`,
          props: {
            agentId,
            test,
            canRun: v?.canRun === true && v.version !== undefined,
            canWrite: v?.canWrite === true
          },
          onEmit: { AskedToRun: () => AgentTestsMessage.AskedToRun({ testId: test.id }) }
        })
      ),
      m.message !== null && h.p.class("muted").attr("role", "status").children(m.message),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      v?.canRun === true && v.version !== undefined && v.tests.length > 0 && h.div.class("row").children(
        h.button.class("primary").attr("type", "button").disabled(h.isRunning(RunTests))
          .on("click", AgentTestsMessage.ClickedRunAll()).children(`Run all (${TIMES} times each)`)
      )
    )
  }
})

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
const TryForm = Html.component({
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

// ---- Making or changing an agent ----

const FieldType = Schema.Literals(["string", "number", "boolean"])
const fieldTypeOf = (v: string) => v === "string" || v === "number" || v === "boolean" ? v : undefined
const Field = Schema.Struct({ name: Schema.String, type: FieldType, description: Schema.String })
type Field = typeof Field.Type

const PeersSchema = DefinitionsViewSchema.fields.peers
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
const suggestedModel = (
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
const membersOf = (agents: ReadonlyArray<{ readonly spec: AgentSpecData }>) =>
  agents.map((a) => a.spec).filter((s) => !s.team && !s.peers && !s.conversation)

/** A new agent, or `initial` changed: saving that makes a new version, and whatever admitted the old one is stale. */
const AgentForm = Html.component({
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
        h.legend("Peers, on other platforms"),
        h.p.class("muted").children(
          "It may hand them tasks as it does a team, 5 of both in all. What it writes in a task leaves this platform."
        ),
        ...[
          ...h.props.peers,
          ...m.peers.filter((id) => !h.props.peers.some((p) => p.id === id)).map((id) => ({
            id,
            description: "not one of the tenant's peers any more: untick it to save",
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

// ---- One agent ----

const AgentCardMessage = UiSchema.TaggedEnum({
  ClickedTry: {},
  ClickedTests: {},
  ClickedEdit: {},
  ClosedEditor: {},
  ConfirmedDelete: {},
  Failed: { reason: Schema.String }
})

/** An agent made here, whether the worker serves it, and what may be done with it. */
const AgentCard = Html.component({
  name: "AgentCard",
  props: Schema.Struct({
    agent: SavedAgentSchema,
    tools: Schema.Array(ToolChoiceSchema),
    members: Schema.Array(AgentSpecDataSchema),
    skills: Schema.Array(SkillViewSchema),
    peers: PeersSchema,
    canChange: Schema.Boolean,
    canTry: Schema.Boolean
  }),
  model: Schema.Struct({
    editing: Schema.Boolean,
    trying: Schema.Boolean,
    testing: Schema.Boolean,
    error: Schema.NullOr(Schema.String)
  }),
  message: AgentCardMessage
}).make({
  init: () => ({ editing: false, trying: false, testing: false, error: null }),
  update: {
    ClickedTry: ($) => $.evolve({ trying: (t) => !t }),
    ClickedTests: ($) => $.evolve({ testing: (t) => !t }),
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClosedEditor: ($) => $.evolve({ editing: false }),
    ConfirmedDelete: ($) =>
      $.evolve({ error: null }).run(
        DeleteAgent.make({ agentId: $.props.agent.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: failedWith(AgentCardMessage.Failed)
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { agent: a, canChange, canTry, tools } = h.props
    if (m.editing) {
      return h.div(AgentForm(h, {
        key: `edit:${a.id}`,
        props: {
          tools,
          members: h.props.members.filter((o) => o.id !== a.id),
          skills: h.props.skills,
          peers: h.props.peers,
          initial: a.spec,
          taken: [],
          suggested: DEFAULT_MODEL
        },
        onEmit: { Closed: () => AgentCardMessage.ClosedEditor() }
      }))
    }
    return h.div.class("card").attr("aria-label", `agent ${a.id}`).children(
      h.div(
        h.strong(a.id),
        " ",
        h.span.class("muted").children(a.spec.name),
        " ",
        h.span.class("badge", `badge-${a.ready ? "approved" : "pending"}`)
          .children(a.ready ? "served by the worker" : "waiting for the worker")
      ),
      h.div.class("muted").children(
        `${
          a.spec.model.provider ?? ""
        } ${a.spec.model.id} · up to ${a.spec.limits.maxSteps} steps · ${a.spec.riskTier}${
          a.spec.team ? ` · leads ${a.spec.team.join(", ")}` : ""
        }${a.spec.peers ? ` · asks ${a.spec.peers.join(", ")}` : ""}${
          a.spec.conversation ? " · talks with a person" : ""
        } · created by ${a.createdBy}${a.updatedBy ? ` · changed by ${a.updatedBy}` : ""} · version ${short(a.version)}`
      ),
      h.div.class("wrap").children(a.spec.instructions),
      h.div.class("muted").children(`Tools: ${a.spec.tools.join(", ")}`),
      (a.spec.skills?.length ?? 0) > 0 && h.div.class("muted").children(`Skills: ${(a.spec.skills ?? []).join(", ")}`),
      h.details(h.summary("JSON"), h.pre(JSON.stringify(a.spec, null, 2))),
      h.div.class("row").children(
        canTry && h.button.class("primary").attr("type", "button").attr("aria-expanded", aria(m.trying && a.ready))
          .disabled(!a.ready).on("click", AgentCardMessage.ClickedTry()).children("Try"),
        h.button.attr("type", "button").attr("aria-pressed", aria(m.testing))
          .on("click", AgentCardMessage.ClickedTests()).children("Tests"),
        canChange && h.button.attr("type", "button").on("click", AgentCardMessage.ClickedEdit()).children("Edit"),
        canChange && ConfirmButton(h, {
          key: "delete",
          props: { label: "Delete", confirm: "Click again to delete this agent", busy: h.isRunning(DeleteAgent) },
          onEmit: { Confirmed: () => AgentCardMessage.ConfirmedDelete() }
        })
      ),
      canTry && !a.ready && h.p.class("muted").children(
        "It can be tried once the worker serves this version, a few seconds after it is saved. A worker that does not "
          + "pick it up is not running, or cannot reach one of the agent's tools."
      ),
      m.trying && a.ready && TryForm(h, { key: "try", props: { agent: a } }),
      m.testing && AgentTests(h, { key: "tests", props: { agentId: a.id } }),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

// ---- The page ----

const AgentsPageMessage = UiSchema.TaggedEnum({ ClickedNew: {}, ClosedForm: {} })

/** Agents made in the console: made, changed, tried and tested here, and served by the generic worker. */
export const AgentsPage = Html.component({
  name: "AgentsPage",
  model: Schema.Struct({ adding: Schema.Boolean }),
  message: AgentsPageMessage,
  queries: { view: { query: GetDefinitions, args: () => ({}) } }
}).make({
  init: () => ({ adding: false }),
  update: {
    ClickedNew: ($) => $.evolve({ adding: true }),
    ClosedForm: ($) => $.evolve({ adding: false })
  },
  view: (h, m) =>
    h.section(
      h.h2("Agents"),
      h.p.class("muted").children(
        "Agents made here are stored by the platform and served by the generic worker. Try one here: it reads for "
          + "real and stops before its first change. To run it for others, make a job for it under Jobs; a manager "
          + "admits the job. Agents defined in git are changed in git, not here."
      ),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) =>
          h.div(
            // The way to make one, and its form, come before the list: a long list would hide them below it.
            view.canCreate && !m.adding && h.button.class("primary").attr("type", "button")
              .on("click", AgentsPageMessage.ClickedNew()).children("New agent"),
            m.adding && AgentForm(h, {
              key: "form:new",
              props: {
                tools: view.tools,
                members: membersOf(view.agents),
                skills: view.skills,
                peers: view.peers,
                initial: null,
                taken: view.agentIds,
                suggested: suggestedModel(view.agents)
              },
              onEmit: { Closed: () => AgentsPageMessage.ClosedForm() }
            }),
            view.agents.length === 0 && h.p.class("muted").children(
              "No agents have been made here yet.",
              view.canCreate && view.tools.length === 0
                ? " To give one tools, add an API under APIs or install a server from the Catalog first."
                : ""
            ),
            ...view.agents.map((agent) =>
              AgentCard(h, {
                key: agent.id,
                props: {
                  agent,
                  tools: view.tools,
                  members: membersOf(view.agents),
                  skills: view.skills,
                  peers: view.peers,
                  canChange: view.canCreate,
                  canTry: view.canTry
                }
              })
            )
          )
      })
    )
})
