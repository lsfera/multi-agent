import {
  AgentSpecDataSchema,
  SavedAgentSchema,
  SkillViewSchema,
  ToolChoiceSchema,
  UserSchema
} from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DeleteAgent } from "../api/commands"
import { GetDefinitions } from "../api/queries"
import { DEFAULT_MODEL } from "../forms"
import { canOpen } from "../nav"
import { AppRoute } from "../routes"
import { short } from "../short"
import { aria, ConfirmButton, failureText, Loading, PageHeader, PartOfPack, Problem } from "../ui"
import { AgentForm, membersOf, PeersSchema, suggestedModel } from "./agents/AgentForm"
import { AgentTests } from "./agents/AgentTests"
import { failedWith } from "./agents/helpers"
import { TryForm } from "./agents/TryForm"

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
    canTry: Schema.Boolean,
    /** Whether the reader has the Jobs page, so the way to this agent's jobs is shown. */
    canOpenJobs: Schema.Boolean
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
    const changeable = canChange && a.pack === undefined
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
      h.props.canOpenJobs && h.div.children(
        h.a.attr("href", AppRoute.Jobs.href({ search: { find: a.id } })).children("Jobs of this agent")
      ),
      h.details(h.summary("JSON"), h.pre(JSON.stringify(a.spec, null, 2))),
      a.pack !== undefined && PartOfPack(h, a.pack),
      h.div.class("row").children(
        canTry && h.button.class("primary").attr("type", "button").attr("aria-expanded", aria(m.trying && a.ready))
          .disabled(!a.ready).on("click", AgentCardMessage.ClickedTry()).children("Try"),
        h.button.attr("type", "button").attr("aria-pressed", aria(m.testing))
          .on("click", AgentCardMessage.ClickedTests()).children("Tests"),
        changeable && h.button.attr("type", "button").on("click", AgentCardMessage.ClickedEdit()).children("Edit"),
        changeable && ConfirmButton(h, {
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
  props: Schema.Struct({ user: UserSchema }),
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
      PageHeader(
        h,
        "Agents",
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
                  canTry: view.canTry,
                  canOpenJobs: canOpen(h.props.user, "Jobs")
                }
              })
            )
          )
      })
    )
})
