import type { Agent, User } from "@agent-platform/contracts"
import {
  AgentSchema,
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
import { DeleteAgent, ForgetAgent } from "../api/commands"
import { GetAgents, GetDefinitions } from "../api/queries"
import { DEFAULT_MODEL } from "../forms"
import { matches, paginate } from "../list"
import { canOpen } from "../nav"
import { AppRoute } from "../routes"
import { short } from "../short"
import {
  Accordion,
  aria,
  Cell,
  ConfirmButton,
  EmptyState,
  failureText,
  Loading,
  PageHeader,
  Pager,
  PartOfPack,
  Problem,
  SearchBox
} from "../ui"
import { count, firstLine } from "../words"
import { AgentForm, membersOf, PeersSchema, suggestedModel } from "./agents/AgentForm"
import { AgentTests } from "./agents/AgentTests"
import { failedWith } from "./agents/helpers"
import { TryForm } from "./agents/TryForm"

type SavedAgent = typeof SavedAgentSchema.Type

// ---- One agent ----

/** What it was made with and by whom, in one line, for what has to be matched with a file or a log. */
const madeWith = (a: SavedAgent) =>
  `created by ${a.createdBy}${a.updatedBy ? ` · changed by ${a.updatedBy}` : ""} · version ${short(a.version)}`

/** The kinds of thing an agent can reach, counted: what tells most about it at a glance. */
const reach = (a: {
  readonly tools: ReadonlyArray<unknown>
  readonly skills?: ReadonlyArray<string> | undefined
  readonly team?: ReadonlyArray<string> | undefined
  readonly peers?: ReadonlyArray<string> | undefined
}) =>
  [
    a.tools.length > 0 ? count(a.tools.length, "tool") : undefined,
    a.skills?.length ? count(a.skills.length, "skill") : undefined,
    a.team?.length ? `leads ${count(a.team.length, "agent")}` : undefined,
    a.peers?.length ? `asks ${count(a.peers.length, "agent")} elsewhere` : undefined
  ].filter((x) => x !== undefined).join(", ") || "nothing beyond its instructions"

const trust = (riskTier: string) => riskTier === "low_trust" ? "low trust" : `${riskTier} trust`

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
    const fact = (term: string, detail: string) => h.div.key(term).children(h.dt(term), h.dd(detail))
    const names = (term: string, ids: ReadonlyArray<string> | undefined) =>
      ids !== undefined && ids.length > 0 && fact(term, ids.join(", "))
    return h.div.class("card", "job").attr("aria-label", `agent ${a.id}`).children(
      h.div.class("job-head").children(
        h.div.class("job-title").children(
          h.h2(a.spec.name),
          h.span.class("muted").children(`${a.id} · made here`)
        ),
        h.span.class("badge", `badge-${a.ready ? "approved" : "pending"}`)
          .children(a.ready ? "served by the worker" : "waiting for the worker")
      ),
      a.spec.description !== "" && h.p.class("lead").children(a.spec.description),
      Accordion(
        h,
        { title: "Instructions", hint: firstLine(a.spec.instructions) },
        h.div.class("wrap", "long").children(a.spec.instructions)
      ),
      Accordion(
        h,
        { title: "What it may use", hint: reach(a.spec) },
        h.dl(
          names("Tools", a.spec.tools),
          names("Skills", a.spec.skills),
          names("Leads", a.spec.team),
          names("Asks, elsewhere", a.spec.peers),
          fact("Model", `${a.spec.model.provider ?? ""} ${a.spec.model.id}`.trim()),
          fact("At most", count(a.spec.limits.maxSteps, "step")),
          fact("Trust", trust(a.spec.riskTier)),
          a.spec.conversation === true && fact("Conversation", "talks with a person")
        )
      ),
      Accordion(h, { title: "As a file", hint: madeWith(a) }, h.pre(JSON.stringify(a.spec, null, 2))),
      h.props.canOpenJobs && h.div.children(
        h.a.attr("href", AppRoute.Jobs.href({ search: { find: a.id } })).children("Jobs of this agent")
      ),
      a.pack !== undefined && PartOfPack(h, a.pack),
      h.div.class("row", "wrapping").children(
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

// ---- One agent from git ----

const GitAgentCardMessage = UiSchema.TaggedEnum({
  ConfirmedForget: {},
  SucceededForget: {},
  Failed: { reason: Schema.String }
})
const GitAgentCardEvents = UiSchema.TaggedEnum({ Forgot: {} })

/** An agent a worker serves from a file in git: what it may call, read here and changed there. */
const GitAgentCard = Html.component({
  name: "GitAgentCard",
  props: Schema.Struct({ agent: AgentSchema, canForget: Schema.Boolean, canOpenJobs: Schema.Boolean }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: GitAgentCardMessage,
  events: GitAgentCardEvents
}).make({
  init: () => ({ error: null }),
  update: {
    ConfirmedForget: ($) =>
      $.evolve({ error: null }).run(
        ForgetAgent.make({ agentId: $.props.agent.id }).pipe(Command.match({
          onSuccess: () => GitAgentCardMessage.SucceededForget(),
          onFailure: failedWith(GitAgentCardMessage.Failed)
        }))
      ),
    SucceededForget: ($) => $.emit(GitAgentCardEvents.Forgot()),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { agent: a, canForget, canOpenJobs } = h.props
    return h.div.class("card", "job").attr("aria-label", `agent ${a.id}`).children(
      h.div.class("job-head").children(
        h.div.class("job-title").children(h.h2(a.name), h.span.class("muted").children(a.id)),
        h.span.class("badge").children("from git")
      ),
      a.description !== "" && h.p.class("lead").children(a.description),
      Accordion(
        h,
        { title: "What it may use", hint: reach(a) },
        a.tools.length > 0 && h.table.class("stack").children(
          h.thead(h.tr(
            ["Tool", "Effect", "Data", "What it does"].map((c) => h.th.key(c).attr("scope", "col").children(c))
          )),
          h.tbody(a.tools.map((t) =>
            h.tr.key(t.name).children(
              Cell(h, "Tool").children(h.code(t.name)),
              Cell(h, "Effect").children(
                h.span.class("badge", t.sideEffect === "write" ? "badge-pending" : "badge-approved")
                  .children(t.sideEffect === "write" ? "changes something" : "reads")
              ),
              Cell(h, "Data").children(t.classification),
              Cell(h, "What it does").children(t.description)
            )
          ))
        ),
        h.dl(
          (a.skills?.length ?? 0) > 0 && h.div.key("skills").children(h.dt("Skills"), h.dd(a.skills?.join(", "))),
          (a.team?.length ?? 0) > 0 && h.div.key("team").children(h.dt("Leads"), h.dd(a.team?.join(", "))),
          (a.peers?.length ?? 0) > 0 &&
            h.div.key("peers").children(h.dt("Asks, elsewhere"), h.dd(a.peers?.join(", "))),
          h.div.key("steps").children(h.dt("At most"), h.dd(count(a.limits.maxSteps, "step"))),
          h.div.key("trust").children(h.dt("Trust"), h.dd(trust(a.riskTier)))
        ),
        a.tools.length > 0 && h.div.class("muted").children(
          "Which calls need approval is decided by policy, not by the agent."
        )
      ),
      canOpenJobs && h.div.children(
        h.a.attr("href", AppRoute.Jobs.href({ search: { find: a.id } })).children("Jobs of this agent")
      ),
      canForget && Accordion(
        h,
        { title: "Where it comes from", hint: "a file in git, and changed there" },
        h.p.class("muted").children(
          "Once its file is gone and no worker serves it any more, forget it here: its id is then free. A worker that "
            + "still serves it brings it back within seconds."
        ),
        h.div.children(ConfirmButton(h, {
          key: "forget",
          props: { label: "Forget", confirm: "Click again to forget this agent", busy: h.isRunning(ForgetAgent) },
          onEmit: { Confirmed: () => GitAgentCardMessage.ConfirmedForget() }
        }))
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

// ---- The page ----

/** Where an agent was made. */
const OriginSchema = Schema.Literals(["all", "here", "git"])
type Origin = typeof OriginSchema.Type
const ORIGINS: ReadonlyArray<{ readonly id: Origin; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "here", label: "Made here" },
  { id: "git", label: "From git" }
]

type Listed =
  { readonly id: string } &
  (
    | { readonly from: "here"; readonly saved: SavedAgent }
    | { readonly from: "git"; readonly registered: Agent }
  )

/** Every agent the reader may see: those made here first, since they can be changed here, each group by name. */
export const listed = (saved: ReadonlyArray<SavedAgent>, registered: ReadonlyArray<Agent>): ReadonlyArray<Listed> => {
  const mine = new Set(saved.map((a) => a.id))
  return [
    ...[...saved].sort((a, b) => a.spec.name.localeCompare(b.spec.name))
      .map((a) => ({ id: a.id, from: "here" as const, saved: a })),
    // One made here is registered too, by the worker that serves it; it is listed once.
    ...registered.filter((a) => a.source !== "console" && !mine.has(a.id)).sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({ id: a.id, from: "git" as const, registered: a }))
  ]
}

const searchable = (l: Listed) =>
  l.from === "here"
    ? [l.id, l.saved.spec.name, l.saved.spec.description, ...l.saved.spec.tools, ...(l.saved.spec.team ?? [])]
    : [
      l.id,
      l.registered.name,
      l.registered.description,
      ...l.registered.tools.map((t) => t.name),
      ...(l.registered.team ?? [])
    ]

/** Whether the reader may read the agents the workers registered; the API decides the same (policy, agents/read). */
const seesRegistered = (user: User) => user.roles.includes("operator") || user.roles.includes("tenant_admin")

const AgentsPageMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClosedForm: {},
  ChoseOrigin: { origin: OriginSchema },
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number },
  ForgotAgent: { agentId: Schema.String }
})

/** The tenant's agents: those made here, changed, tried and tested here, and those a worker serves from git. */
export const AgentsPage = Html.component({
  name: "AgentsPage",
  props: Schema.Struct({ user: UserSchema, find: Schema.String }),
  model: Schema.Struct({
    adding: Schema.Boolean,
    origin: OriginSchema,
    search: Schema.String,
    page: Schema.Number,
    /** The agent just forgotten. */
    forgot: Schema.NullOr(Schema.String)
  }),
  message: AgentsPageMessage,
  queries: {
    view: { query: GetDefinitions, args: () => ({}) },
    registered: { query: GetAgents, args: ({ props }) => seesRegistered(props.user) ? {} : undefined }
  }
}).make({
  init: ($) => ({ adding: false, origin: "all" as const, search: $.props.find, page: 0, forgot: null }),
  update: {
    ClickedNew: ($) => $.evolve({ adding: true }),
    ClosedForm: ($) => $.evolve({ adding: false }),
    // Another list starts from its first page.
    ChoseOrigin: ($, { origin }) => $.evolve({ origin, page: 0 }),
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page }),
    ForgotAgent: ($, { agentId }) => $.evolve({ forgot: agentId })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "Agents",
        "What works for this tenant, and what each may use. One made here can be tried here: it reads for real and "
          + "stops before its first change. To run an agent for others, make a job for it under Jobs. An agent from "
          + "git is changed in git."
      ),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) => {
          const { registered } = h.queries
          const all = listed(view.agents, AsyncResult.isSuccess(registered) ? registered.value : [])
          const of = (origin: Origin) => origin === "all" ? all : all.filter((l) => l.from === origin)
          const found = of(m.origin).filter((l) => matches(m.search, searchable(l)))
          const paged = paginate(found, m.page)
          const reads = seesRegistered(h.props.user)
          const unread = reads
            ? []
            : view.agentIds.filter((id) => !all.some((l) => l.id === id) && matches(m.search, [id]))
          return h.div(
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
            AsyncResult.isFailure(registered) && Problem(h, `The agents from git: ${failureText(registered)}`),
            m.forgot !== null && h.p.class("notice").attr("role", "status").children(
              `Forgot ${m.forgot}. If a worker still serves it, it is back within seconds: look again before you use its id.`
            ),
            all.length === 0
              ? EmptyState(
                h,
                "No agents yet.",
                view.canCreate
                  ? view.tools.length === 0
                    ? "To give one tools, add an API under APIs or install a server from the Catalog first. Or install "
                      + "a pack, which brings an agent with all it needs."
                    : "Make one with New agent."
                  : "An agent appears here once a tenant administrator has made one."
              )
              : h.div.key("find").class("row", "wrapping", "filters").children(
                h.div.class("row", "wrapping").children(
                  // With one kind to read there is nothing to choose between.
                  reads && h.div.class("row", "wrapping").attrs({ role: "group", "aria-label": "Where it was made" })
                    .children(
                      ORIGINS.map((o) =>
                        h.button.key(o.id).attr("type", "button")
                          .class("tab", o.id === m.origin && "active")
                          .attr("aria-pressed", aria(o.id === m.origin))
                          .on("click", AgentsPageMessage.ChoseOrigin({ origin: o.id }))
                          .children(`${o.label} `, h.span.class("muted").children(String(of(o.id).length)))
                      )
                    ),
                  SearchBox(h, {
                    label: "Find an agent",
                    placeholder: "Find by name, tool or team",
                    value: m.search,
                    onInput: (search) => AgentsPageMessage.UpdatedSearch({ search })
                  })
                ),
                Pager(h, {
                  noun: "agents",
                  one: "agent",
                  paged,
                  previous: AgentsPageMessage.WentToPage({ page: paged.page - 1 }),
                  next: AgentsPageMessage.WentToPage({ page: paged.page + 1 })
                })
              ),
            all.length > 0 && found.length === 0 && unread.length === 0 && h.p.key("none").class("muted").children(
              m.origin === "all"
                ? "No agent matches. Clear the search."
                : `No agent matches. Choose "All" or clear the search.`
            ),
            ...paged.items.map((l) =>
              l.from === "here"
                ? AgentCard(h, {
                  key: l.id,
                  props: {
                    agent: l.saved,
                    tools: view.tools,
                    members: membersOf(view.agents),
                    skills: view.skills,
                    peers: view.peers,
                    canChange: view.canCreate,
                    canTry: view.canTry,
                    canOpenJobs: canOpen(h.props.user, "Jobs")
                  }
                })
                : GitAgentCard(h, {
                  key: `git:${l.id}`,
                  props: {
                    agent: l.registered,
                    canForget: view.canCreate,
                    canOpenJobs: canOpen(h.props.user, "Jobs")
                  },
                  onEmit: { Forgot: () => AgentsPageMessage.ForgotAgent({ agentId: l.id }) }
                })
            ),
            // A manager does not read what the workers registered; what such an agent does is said with its job.
            unread.length > 0 && h.p.key("unread").class("muted").children(
              `From git, and described with their jobs: ${unread.join(", ")}.`
            )
          )
        }
      })
    )
})
