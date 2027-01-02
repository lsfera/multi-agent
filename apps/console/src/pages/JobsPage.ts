import type { JobView, Role, User } from "@agent-platform/contracts"
import { JobGrantsSchema, JobViewSchema, roleNames, RoleSchema, UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { AdmitJob, DeleteJob, PauseJob, RevokeJob, RunJob, RunTests, TestRelease } from "../api/commands"
import { GetJobs } from "../api/queries"
import { matches, paginate } from "../list"
import { canOpen } from "../nav"
import { AppRoute, openRun } from "../routes"
import { short } from "../short"
import { exact } from "../time"
import {
  Accordion,
  Badge,
  ConfirmButton,
  EmptyState,
  failureText,
  Icon,
  Loading,
  PageHeader,
  Pager,
  PartOfPack,
  Problem,
  RunLink,
  SearchBox
} from "../ui"
import { count, roleText, scheduleText } from "../words"
import { beyondTheForm } from "./jobFacts"
import { NewJobForm } from "./NewJobForm"

const at = (iso: string | undefined) => iso ? exact(iso) : "none"

/** How a job starts, in a few words for the closed card. */
const starts = (j: JobView) =>
  [
    j.manual ? (j.chat ? "in a chat" : "by hand") : undefined,
    j.push ? (j.push.format === "stripe" ? "a Stripe webhook" : "a webhook") : undefined,
    j.a2a ? "another platform's agents" : undefined,
    j.schedule ? scheduleText(j.schedule) : undefined
  ].filter(Boolean).join(", ")

/** How a job starts, in full. */
const trigger = (j: JobView) =>
  [
    j.manual ? (j.chat ? "started by a person, in a chat" : "started by hand") : undefined,
    j.push
      ? `${
        j.push.format === "stripe" ? "Stripe webhook" : "webhook"
      } ${j.push.eventType} at /hooks/${j.id} (max ${j.push.ratePerMinute}/min, ${j.push.maxConcurrent} at once; every write waits for a human)`
      : undefined,
    j.a2a
      ? `called by the agents ${j.a2a.clients.join(", ")} with ${
        Object.entries(j.a2a.input).map(([name, type]) => `${name} (${type})`).join(", ") || "no fields"
      } (max ${j.a2a.ratePerMinute}/min, ${j.a2a.maxConcurrent} at once; every write waits for a human)`
      : undefined,
    j.schedule
      ? (j.schedule.cron ? `cron ${j.schedule.cron} (${j.schedule.timezone})` : `every ${j.schedule.every}`)
      : undefined
  ].filter(Boolean).join(" + ")

const STATUS_TEXT = { admitted: "admitted", not_admitted: "not admitted", stale: "changed since admitted" } as const
const TEST_TEXT = {
  running: "running",
  pass: "passed",
  fail: "failed",
  would_write: "stopped before a change"
} as const

const lines = (o: Readonly<Record<string, string | number | boolean>>) =>
  Object.entries(o).map(([k, v]) => `${k}: ${v}`).join("\n")

/** What happened to a skill since the job was admitted; nothing to say when it is as it was. */
const SKILL_STATE = { read: "", added: "new", changed: "changed", removed: "no longer read" } as const

// ---- Admitting a release ----

const ASSIGNABLE: ReadonlyArray<Role> = roleNames.filter((r) => r !== "manager")
const KINDS = ["view", "edit", "run"] as const
const Kind = Schema.Literals(KINDS)

const AdmitFormMessage = UiSchema.TaggedEnum({
  ToggledGrant: { kind: Kind, role: RoleSchema, on: Schema.Boolean },
  ToggledWaiver: { tool: Schema.String, on: Schema.Boolean },
  ClickedSave: {}
})
const AdmitFormEvents = UiSchema.TaggedEnum({
  Saved: { grants: JobGrantsSchema, release: Schema.String, waiveApproval: Schema.Array(Schema.String) }
})

const toggled = <A>(list: ReadonlyArray<A>, item: A, on: boolean) =>
  on ? (list.includes(item) ? list : [...list, item]) : list.filter((x) => x !== item)

/**
 * Which roles may view, edit and run a job, and which write tools skip approval on its schedule. The release is the
 * one seen when the form opened: a change while it is open is refused by the API, not admitted unread.
 */
const AdmitForm = Html.component({
  name: "AdmitForm",
  props: Schema.Struct({
    release: Schema.String,
    initial: Schema.NullOr(JobGrantsSchema),
    writeTools: Schema.Array(Schema.String),
    onceTools: Schema.Array(Schema.String),
    waived: Schema.Array(Schema.String)
  }),
  model: Schema.Struct({ seen: Schema.String, grants: JobGrantsSchema, waived: Schema.Array(Schema.String) }),
  message: AdmitFormMessage,
  events: AdmitFormEvents
}).make({
  init: ($) => ({
    seen: $.props.release,
    grants: $.props.initial ?? { view: [], edit: [], run: [] },
    waived: $.props.waived
  }),
  update: {
    ToggledGrant: ($, { kind, on, role }) =>
      $.evolve({ grants: (g) => ({ ...g, [kind]: toggled(g[kind], role, on) }) }),
    ToggledWaiver: ($, { on, tool }) => $.evolve({ waived: (w) => toggled(w, tool, on) }),
    ClickedSave: ($) =>
      $.emit(AdmitFormEvents.Saved({ grants: $.model.grants, release: $.model.seen, waiveApproval: $.model.waived }))
  },
  view: (h, m) =>
    h.div.class("card").children(
      h.p.class("muted").children(
        `You are admitting release ${short(m.seen)}. Roles that may view, edit (pause or resume the schedule) and run `
          + "this job. Nothing is granted unless ticked."
      ),
      m.seen !== h.props.release &&
        h.p.class("error").children("It changed while this was open: close and open it again."),
      h.table(
        h.thead(h.tr(
          h.th("Role"),
          ...KINDS.map((k) =>
            h.th.key(k).children(
              h.span.class("grant-icon").children(Icon(h, k)),
              k === "view" ? " View" : k === "edit" ? " Edit" : " Run"
            )
          )
        )),
        h.tbody(ASSIGNABLE.map((r) =>
          h.tr.key(r).children(
            h.th.attr("scope", "row").children(roleText(r)),
            ...KINDS.map((k) =>
              h.td.key(k).children(
                h.input.attrs({ type: "checkbox", "aria-label": `${k} ${roleText(r)}` })
                  .checked(m.grants[k].includes(r))
                  .on("change", ({ checked }) => AdmitFormMessage.ToggledGrant({ kind: k, role: r, on: checked }))
              )
            )
          )
        ))
      ),
      h.props.writeTools.length > 0 && h.p.class("muted").children(
        "Write tools that skip human approval when the job runs on its schedule. Runs started by hand still ask a "
          + "human, and hard limits still apply."
      ),
      ...h.props.writeTools.map((t) =>
        h.label.key(t).children(
          h.input.attrs({ type: "checkbox", "aria-label": `waive approval ${t}` }).checked(m.waived.includes(t))
            .on("change", ({ checked }) => AdmitFormMessage.ToggledWaiver({ tool: t, on: checked })),
          ` ${t}`
        )
      ),
      h.props.onceTools.length > 0 && h.p.class("muted").children(
        `Cannot be repeated safely, so a person approves every call, on the schedule too: ${
          h.props.onceTools.join(", ")
        }.`
      ),
      h.button.class("primary").attr("type", "button").on("click", AdmitFormMessage.ClickedSave())
        .children("Save assignments")
    )
})

// ---- One job ----

const Notice = Schema.Struct({ text: Schema.String, runId: Schema.NullOr(Schema.String), failed: Schema.Boolean })

const JobCardMessage = UiSchema.TaggedEnum({
  ClickedRunNow: {},
  SucceededRunJob: { runId: Schema.String },
  ClickedPause: {},
  SucceededPauseJob: { paused: Schema.Boolean },
  ClickedTest: {},
  SucceededTestRelease: { runId: Schema.String },
  ClickedRunTests: {},
  SucceededRunTests: { started: Schema.Number },
  ClickedAdmit: {},
  SavedAssignments: {
    grants: JobGrantsSchema,
    release: Schema.String,
    waiveApproval: Schema.Array(Schema.String)
  },
  SucceededAdmitJob: {},
  ConfirmedRevoke: {},
  SucceededRevokeJob: {},
  ConfirmedDelete: {},
  SucceededDeleteJob: {},
  ClickedEdit: {},
  ClosedEditor: {},
  Failed: { reason: Schema.String }
})

const failed = (e: { readonly message: string }) => JobCardMessage.Failed({ reason: e.message })
const said = (text: string, runId: string | null = null) => ({ text, runId, failed: false })

/** A job, what it does and how it was admitted, with what the reader's roles let them do with it. */
const JobCard = Html.component({
  name: "JobCard",
  props: Schema.Struct({ job: JobViewSchema, user: UserSchema }),
  model: Schema.Struct({ notice: Schema.NullOr(Notice), admitting: Schema.Boolean, changing: Schema.Boolean }),
  message: JobCardMessage
}).make({
  init: () => ({ notice: null, admitting: false, changing: false }),
  update: {
    // The run's page is where to watch it; Back returns here.
    ClickedRunNow: ($) =>
      $.run(
        RunJob.make({ jobId: $.props.job.id }).pipe(Command.match({
          onSuccess: ({ runId }) => JobCardMessage.SucceededRunJob({ runId }),
          onFailure: failed
        }))
      ),
    SucceededRunJob: ($, { runId }) => $.run(openRun(runId)),
    ClickedPause: ($) =>
      $.run(
        PauseJob.make({ jobId: $.props.job.id, paused: !($.props.job.schedule?.paused ?? false) }).pipe(
          Command.match({ onSuccess: ({ paused }) => JobCardMessage.SucceededPauseJob({ paused }), onFailure: failed })
        )
      ),
    SucceededPauseJob: ($, { paused }) => $.evolve({ notice: said(paused ? "Paused." : "Resumed.") }),
    ClickedTest: ($) =>
      $.run(
        TestRelease.make({ jobId: $.props.job.id }).pipe(Command.match({
          onSuccess: ({ runId }) => JobCardMessage.SucceededTestRelease({ runId }),
          onFailure: failed
        }))
      ),
    SucceededTestRelease: ($, { runId }) => $.evolve({ notice: said("Testing this release in ", runId) }),
    ClickedRunTests: ($) =>
      $.run(
        RunTests.make({ agentId: $.props.job.agentId, times: 3 }).pipe(Command.match({
          onSuccess: ({ runIds }) => JobCardMessage.SucceededRunTests({ started: runIds.length }),
          onFailure: failed
        }))
      ),
    SucceededRunTests: ($, { started }) => $.evolve({ notice: said(`Started ${started} test runs.`) }),
    ClickedAdmit: ($) => $.evolve({ admitting: (a) => !a }),
    SavedAssignments: ($, { grants, release, waiveApproval }) =>
      $.run(
        AdmitJob.make({ jobId: $.props.job.id, release, grants, waiveApproval }).pipe(Command.match({
          onSuccess: () => JobCardMessage.SucceededAdmitJob(),
          onFailure: failed
        }))
      ),
    SucceededAdmitJob: ($) => $.evolve({ admitting: false, notice: said("Admitted.") }),
    ConfirmedRevoke: ($) =>
      $.run(
        RevokeJob.make({ jobId: $.props.job.id }).pipe(Command.match({
          onSuccess: () => JobCardMessage.SucceededRevokeJob(),
          onFailure: failed
        }))
      ),
    SucceededRevokeJob: ($) => $.evolve({ notice: said("Removed from the catalog.") }),
    ConfirmedDelete: ($) =>
      $.run(
        DeleteJob.make({ jobId: $.props.job.id }).pipe(Command.match({
          onSuccess: () => JobCardMessage.SucceededDeleteJob(),
          onFailure: failed
        }))
      ),
    SucceededDeleteJob: ($) => $.evolve({ notice: said("Deleted.") }),
    ClickedEdit: ($) => $.evolve({ changing: true }),
    ClosedEditor: ($) => $.evolve({ changing: false }),
    Failed: ($, { reason }) => $.evolve({ notice: { text: reason, runId: null, failed: true } })
  },
  view: (h, m) => {
    const { job, user } = h.props
    if (m.changing) {
      return h.div(NewJobForm(h, {
        key: `edit:${job.id}`,
        props: { initial: job },
        onEmit: { Closed: () => JobCardMessage.ClosedEditor() }
      }))
    }
    const busy = h.isRunning(RunJob) || h.isRunning(PauseJob) || h.isRunning(TestRelease) ||
      h.isRunning(RunTests) || h.isRunning(AdmitJob) || h.isRunning(RevokeJob) || h.isRunning(DeleteJob)
    const s = job.schedule
    const { grants, status } = job.admission
    const admitted = status === "admitted"
    const isManager = user.roles.includes("manager")
    const has = (roles: ReadonlyArray<Role>) => roles.some((r) => user.roles.includes(r))
    const tested = job.releaseTest
    const versions = job.admission.versions
    const entry = (term: string, ...detail: View.Children<typeof JobCardMessage.Type, never>) =>
      h.div.key(term).children(h.dt(term), h.dd(...detail))
    // A block of facts that opens and closes, with a line on what is in it; with nothing to say, no block.
    const facts = (title: string, hint: string, ...detail: View.Children<typeof JobCardMessage.Type, never>) =>
      detail.some((d) => d !== false && d !== null && d !== undefined)
        ? Accordion(h, { title, hint }, h.dl(...detail))
        : null
    return h.div.class("card", "job").attr("aria-label", `job ${job.id}`).children(
      h.div.class("job-head").children(
        h.div.class("job-title").children(
          h.h2(job.name),
          h.span.class("muted").children(
            `${job.id} · agent `,
            // The agent's page, for whoever has one.
            canOpen(user, "Agents")
              ? h.a.attr("href", AppRoute.Agents.href({ search: { find: job.agentId } })).children(job.agentId)
              : job.agentId
          )
        ),
        h.span.class("badge", `badge-${admitted ? "approved" : "pending"}`).children(STATUS_TEXT[status])
      ),
      job.description !== undefined && job.description !== "" && h.p.class("lead").children(job.description),
      job.pack !== undefined && PartOfPack(h, job.pack),
      facts(
        "When it runs",
        starts(job),
        entry("Trigger", trigger(job)),
        h.div.key("Input").children(h.dt("Input"), h.dd.class("wrap").children(lines(job.input) || "none")),
        job.concurrentRuns !== undefined &&
          entry("At once", `${count(job.concurrentRuns, "run")} at work, the others wait their turn`),
        s && admitted && entry(
          "Schedule",
          `${s.paused ? "paused" : "active"} · overlap ${s.overlap} · next ${at(s.nextRuns?.[0])} · last ${
            at(s.lastRunAt)
          }`
        ),
        s && !admitted && entry("Schedule", "not running until a manager admits this job"),
        beyondTheForm(job).length > 0 &&
          entry("It also says", ...beyondTheForm(job).map((x) => h.div.key(x).children(x))),
        admitted && (job.admission.waivedTools?.length ?? 0) > 0 && entry(
          "Approval waived",
          `${
            (job.admission.waivedTools ?? []).join(", ")
          } (scheduled runs only; runs started by hand still ask a human)`
        )
      ),
      facts(
        "What the agent does",
        job.agent
          ? `${count(job.agent.tools.length, "tool")}${job.agent.team ? `, a team of ${job.agent.team.length}` : ""}`
          : "",
        job.agent && entry("Agent may call", job.agent.tools.join(", ")),
        job.agent?.team && h.div.key("Team").children(
          h.dt("Team, admitted with it"),
          h.dd.class("wrap").children(
            job.agent.team.map((m) =>
              h.div.key(m.id).attr("aria-label", `member ${m.id}`).children(
                h.strong(m.id),
                `: ${m.tools.join(", ") || "no tools"}`,
                m.instructions !== undefined && h.details(
                  h.summary("Its instructions"),
                  h.div.class("wrap").children(m.instructions)
                )
              )
            )
          )
        ),
        job.agent?.peers && h.div.key("Peers").children(
          h.dt("Sends tasks to, on other platforms"),
          h.dd.children(
            job.agent.peers.map((p) =>
              h.div.key(p.id).children(
                h.strong(p.id),
                p.host
                  ? `: ${p.description} (${p.host}, may be sent ${p.classification} content)`
                  : ": not one of this tenant's remote agents now"
              )
            )
          )
        ),
        job.agent?.instructions && h.div.key("Instructions").children(
          h.dt("Instructions"),
          h.dd.class("wrap").children(job.agent.instructions)
        ),
        job.skills && h.div.key("Skills").children(
          h.dt("Skills, followed as instructions"),
          h.dd.children(
            ...job.skills.map((s) =>
              h.div.key(s.id).attr("aria-label", `skill ${s.id}`).children(
                h.strong(canOpen(user, "Skills") ? h.a.attr("href", AppRoute.Skills.href()).children(s.id) : s.id),
                SKILL_STATE[s.state] !== "" &&
                  [" ", h.span.class("badge", "badge-pending").children(SKILL_STATE[s.state])],
                s.text !== undefined && h.details(
                  h.summary(s.description ?? "Text"),
                  h.div.class("wrap").children(s.text)
                ),
                s.previous !== undefined && h.details(
                  h.summary("What was admitted"),
                  h.div.class("muted").children(s.previous.description),
                  h.div.class("wrap").children(s.previous.text)
                )
              )
            )
          )
        )
      ),
      facts(
        "Release",
        `${short(job.release)} · ${STATUS_TEXT[status]}`,
        !admitted && entry("Release", `${short(job.release)} · not admitted`),
        admitted && versions && entry(
          "Admitted versions",
          [
            ...(versions.release ? [["release", versions.release] as const] : []),
            ["job", versions.job] as const,
            ...(versions.agent ? [["agent", versions.agent] as const] : []),
            ...Object.entries(versions.integrations ?? {})
          ].map(([name, hash]) => `${name} ${short(hash)}`).join(" · ")
        ),
        grants && admitted && entry(
          "Assignments",
          ...KINDS.map((k) =>
            h.div.key(k).class("grant").children(
              h.span.class("grant-icon").children(Icon(h, k)),
              h.span.class("grant-kind").children(k),
              grants[k].length === 0
                ? h.span.class("muted").children("nobody")
                : grants[k].map((r) => h.span.key(r).class("chip").children(roleText(r)))
            )
          ),
          h.div.key("by").class("muted").children(`admitted by ${job.admission.approvedBy ?? ""}`)
        ),
        job.test && h.div.key("Test: the answer holds").children(
          h.dt("Test: the answer holds"),
          h.dd.class("wrap").children(lines(job.test.expect))
        ),
        job.test && entry(
          "Test of this release",
          ...(tested
            ? [
              Badge(h, tested.result),
              ` ${TEST_TEXT[tested.result]} · by ${tested.by} ${at(tested.at)} · `,
              RunLink(h, tested.runId, "open the run"),
              ...(tested.problems ?? []).map((p) => h.div.key(p).class("muted").children(p))
            ]
            : ["not tested yet"])
        ),
        job.keptTests && entry(
          `Tests of ${job.agentId}`,
          ...job.keptTests.tests.map((t) =>
            h.div.key(t.id).children(
              t.passed + t.failed > 0 && Badge(h, t.failed === 0 ? "pass" : "fail"),
              ` ${t.name} `,
              h.span.class("muted").children(
                (t.passed + t.failed === 0 && t.running === 0
                  ? "not run against this release"
                  : `passed ${t.passed} of ${t.passed + t.failed}`) + (t.running > 0 ? ` · ${t.running} running` : "")
              )
            )
          )
        )
      ),
      status === "stale" && h.p.class("error").children(
        "Something changed after it was admitted: the job, its agent, the keys it uses or an API it reads. It is out "
          + "of the catalog until a manager admits it again."
      ),
      h.div.class("row", "actions").children(
        admitted && job.manual && has(grants?.run ?? []) && (
          job.chat
            ? h.a.class("button", "primary").attr("href", AppRoute.Chat.href({ search: { job: job.id } }))
              .children("Open in chat")
            : h.button.class("primary").attr("type", "button").disabled(busy)
              .on("click", JobCardMessage.ClickedRunNow()).children("Run now")
        ),
        admitted && s && has(grants?.edit ?? []) && h.button.attr("type", "button").disabled(busy)
          .on("click", JobCardMessage.ClickedPause())
          .children(s.paused ? "Resume schedule" : "Pause schedule"),
        job.canTest && h.button.attr("type", "button").disabled(busy || tested?.result === "running")
          .on("click", JobCardMessage.ClickedTest())
          .children(tested ? "Test again" : "Test this release"),
        job.keptTests?.canRun === true && h.button.attr("type", "button")
          .disabled(busy || job.keptTests.tests.some((t) => t.running > 0))
          .on("click", JobCardMessage.ClickedRunTests())
          .children("Run the agent's tests"),
        isManager && h.button.attr("type", "button").on("click", JobCardMessage.ClickedAdmit())
          .children(admitted ? "Change assignments" : "Admit to catalog"),
        job.canEdit && h.button.attr("type", "button").on("click", JobCardMessage.ClickedEdit()).children("Edit job"),
        isManager && status !== "not_admitted" && ConfirmButton(h, {
          key: "revoke",
          props: { label: "Remove from catalog", confirm: "Click again to remove it from the catalog", busy },
          onEmit: { Confirmed: () => JobCardMessage.ConfirmedRevoke() }
        }),
        job.origin === "console" && job.pack === undefined && has(["tenant_admin"]) && ConfirmButton(h, {
          key: "delete",
          props: { label: "Delete job", confirm: "Click again to delete this job", busy },
          onEmit: { Confirmed: () => JobCardMessage.ConfirmedDelete() }
        })
      ),
      m.admitting && isManager && job.test && tested?.result !== "pass" && h.p.class("error").children(
        `${tested ? "The latest test of this release did not pass." : "This release has not been tested."} `
          + "You may still admit it."
      ),
      m.admitting && isManager && job.keptTests?.tests.some((t) => t.failed > 0 || t.passed === 0) &&
        h.p.class("error").children(
          `Not every test of ${job.agentId} has passed against this release. You may still admit it.`
        ),
      m.admitting && isManager && job.pack?.origin === "file" && h.p.class("error").children(
        `This job came with ${job.pack.title}, a pack from a file: nobody reviewed it in git. Read what its agent, `
          + "each member of its team and its skills are told, above, before you admit it."
      ),
      m.admitting && isManager && AdmitForm(h, {
        key: "admit",
        props: {
          release: job.release,
          initial: grants ?? null,
          writeTools: job.writeTools,
          onceTools: job.atMostOnceTools ?? [],
          waived: job.admission.waivedTools ?? []
        },
        onEmit: { Saved: (saved) => JobCardMessage.SavedAssignments(saved) }
      }),
      m.notice !== null && h.p.class(m.notice.failed ? "error" : "muted")
        .attr("role", m.notice.failed ? "alert" : "status")
        .children(
          m.notice.text,
          ...(m.notice.runId === null ? [] : [RunLink(h, m.notice.runId), "."])
        )
    )
  }
})

// ---- The page ----

const JobsPageMessage = UiSchema.TaggedEnum({
  ClickedNewJob: {},
  ClosedNewJob: {},
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number }
})

/** What a search looks in, for a job. */
const searchable = (j: JobView) => [
  starts(j),
  j.id,
  j.name,
  j.agentId,
  j.description,
  trigger(j),
  STATUS_TEXT[j.admission.status],
  j.pack?.title
]

/** The jobs the reader may see: what each does, how it was admitted, and what the reader may do with it. */
export const JobsPage = Html.component({
  name: "JobsPage",
  props: Schema.Struct({ user: UserSchema, find: Schema.String }),
  model: Schema.Struct({ adding: Schema.Boolean, search: Schema.String, page: Schema.Number }),
  message: JobsPageMessage,
  queries: { jobs: { query: GetJobs, args: () => ({}) } }
}).make({
  init: ($) => ({ adding: false, search: $.props.find, page: 0 }),
  update: {
    ClickedNewJob: ($) => $.evolve({ adding: true }),
    ClosedNewJob: ($) => $.evolve({ adding: false }),
    // A new search starts from its first page.
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page })
  },
  view: (h, m) => {
    const user: User = h.props.user
    const admin = user.roles.includes("tenant_admin")
    return h.section(
      PageHeader(
        h,
        "Jobs",
        "A job says when an agent runs and what it is asked. It runs for nobody until a manager admits it and says "
          + "who may view, edit and run it. What a run would change still waits for an approval wherever policy says so."
      ),
      // The way to make one, and its form, come before the list: a long list would hide them below it.
      admin && !m.adding && h.button.class("primary").attr("type", "button")
        .on("click", JobsPageMessage.ClickedNewJob()).children("New job"),
      m.adding && NewJobForm(h, {
        key: "form:new",
        props: { initial: null },
        onEmit: { Closed: () => JobsPageMessage.ClosedNewJob() }
      }),
      AsyncResult.match(h.queries.jobs, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: jobs }) => {
          if (jobs.length === 0) {
            return EmptyState(
              h,
              "No jobs are visible to you.",
              admin
                ? "Make one for an agent with New job."
                : "A job appears here once a manager has admitted it and let one of your roles view it."
            )
          }
          const found = jobs.filter((j) => matches(m.search, searchable(j)))
          const paged = paginate(found, m.page)
          return h.div(
            h.div.class("row", "wrapping", "filters").children(
              SearchBox(h, {
                label: "Find a job",
                placeholder: "Find by name, agent, trigger or status",
                value: m.search,
                onInput: (search) => JobsPageMessage.UpdatedSearch({ search })
              }),
              Pager(h, {
                noun: "jobs",
                one: "job",
                paged,
                previous: JobsPageMessage.WentToPage({ page: paged.page - 1 }),
                next: JobsPageMessage.WentToPage({ page: paged.page + 1 })
              })
            ),
            found.length === 0
              ? h.p.class("muted").children("No job matches. Clear the search.")
              : h.div(...paged.items.map((job) => JobCard(h, { key: job.id, props: { job, user } })))
          )
        }
      })
    )
  }
})
