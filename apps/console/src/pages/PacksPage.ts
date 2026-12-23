import type { InstalledPack, PackBlocker, PackPlan, PackSettingView, PackView, User } from "@agent-platform/contracts"
import { InstalledPackSchema, PackPlanSchema, PackSchema, UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DetachPack, InstallPack, PlanPack, RemovePackFile, UploadPack } from "../api/commands"
import { GetPacks } from "../api/queries"
import { canOpen } from "../nav"
import { AppRoute } from "../routes"
import { short } from "../short"
import { Accordion, ConfirmButton, failureText, Loading, PageHeader, Problem, when } from "../ui"
import { chosen, fieldsOf, said, type Typed, typedFrom } from "./packSettings"

type Part = PackView["parts"][number]

const KINDS: Readonly<Record<Part["kind"], string>> = {
  integration: "API",
  skill: "Skill",
  agent: "Agent",
  job: "Job"
}
const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`
const summaryOf = (parts: ReadonlyArray<{ readonly kind: Part["kind"] }>) =>
  (["integration", "skill", "agent", "job"] as const).flatMap((kind) => {
    const n = parts.filter((p) => p.kind === kind).length
    return n === 0 ? [] : [counted(n, kind === "integration" ? "API" : kind)]
  }).join(", ")

/** Where a pack came from, in words: a file was reviewed by nobody but the people of this tenant. */
const NOT_REVIEWED = "from a file: not reviewed in git"
const whereFrom = (origin: PackView["origin"]) => origin === "git" ? "reviewed in git" : NOT_REVIEWED

/** What is left for people, each with the way to the page where it is done. */
const Todo = <M>(h: Html.H<M>, user: User, todo: PackPlan["todo"], linked: boolean) =>
  h.ul(todo.map((t) =>
    h.li.key(`${t.kind} ${t.reason}`).children(
      t.reason,
      t.kind === "bind_key" && ` (for ${t.jobs.join(", ")})`,
      linked && t.kind === "bind_key" && canOpen(user, "Keys") && [
        " ",
        h.a.key("keys").attr("href", AppRoute.Keys.href()).children("Open Keys")
      ],
      linked && t.kind === "admit_job" && canOpen(user, "Jobs") && [
        " ",
        h.a.key("job").attr("href", AppRoute.Jobs.href({ search: { find: t.jobs[0] ?? "" } })).children("Open the job")
      ]
    )
  ))

// ---- An installed pack ----

const InstalledMessage = UiSchema.TaggedEnum({
  ConfirmedDetach: {},
  SucceededDetach: {},
  Failed: { reason: Schema.String }
})

const InstalledCard = Html.component({
  name: "InstalledPack",
  props: Schema.Struct({
    pack: InstalledPackSchema,
    /** The labels of its settings, when the pack is still there to read them from. */
    labels: Schema.Record(Schema.String, Schema.String),
    user: UserSchema,
    canInstall: Schema.Boolean
  }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: InstalledMessage
}).make({
  init: () => ({ error: null }),
  update: {
    ConfirmedDetach: ($) =>
      $.evolve({ error: null }).run(
        DetachPack.make({ packId: $.props.pack.packId }).pipe(Command.match({
          onSuccess: () => InstalledMessage.SucceededDetach(),
          onFailure: (e) => InstalledMessage.Failed({ reason: e.message })
        }))
      ),
    SucceededDetach: ($) => $.model,
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const p: InstalledPack = h.props.pack
    const settings = Object.entries(p.settings)
    return h.div.class("card").attr("aria-label", `installed pack ${p.packId}`).children(
      h.div(h.strong(p.title), " ", h.span.class("muted").children(`${p.packId} · version ${p.version}`)),
      h.div.class("muted").children(
        `${whereFrom(p.origin)} · installed by ${p.installedBy} `,
        when(h, p.installedAt),
        ` · content ${short(p.hash)}`
      ),
      p.todo !== undefined && (p.todo.length === 0
        ? h.p.class("muted").children("Nothing is left to do: its keys are bound and its jobs are admitted.")
        : h.div.key("todo").attr("aria-label", "still to do").children(
          h.strong("Still to do"),
          Todo(h, h.props.user, p.todo, true)
        )),
      Accordion(
        h,
        { title: "Parts", hint: summaryOf(p.parts) },
        h.ul(p.parts.map((x) =>
          h.li.key(`${x.kind} ${x.id}`).children(
            `${KINDS[x.kind]} ${x.id} `,
            h.span.class("muted").children(`version ${short(x.version)}`)
          )
        ))
      ),
      settings.length > 0 && Accordion(
        h,
        { title: "Settings", hint: "what was chosen here; the rest is as the pack says" },
        h.ul(settings.map(([id, value]) => h.li.key(id).children(`${h.props.labels[id] ?? id}: ${said(value)}`)))
      ),
      h.props.canInstall && h.div.class("row", "wrapping").children(
        ConfirmButton(h, {
          key: "detach",
          props: { label: "Detach", confirm: "Click again to detach this pack", busy: h.isRunning(DetachPack) },
          onEmit: { Confirmed: () => InstalledMessage.ConfirmedDetach() }
        }),
        h.span.class("muted").children(
          "Its parts stay, as if they had been made here by hand: they can be changed and deleted, and no longer follow "
            + "the pack."
        )
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

// ---- Installing one ----

const PackFormMessage = UiSchema.TaggedEnum({
  Typed: { field: Schema.String, value: Schema.String },
  ClickedPreview: {},
  SucceededPlan: { edit: Schema.Number, plan: PackPlanSchema },
  FailedPlan: { edit: Schema.Number, reason: Schema.String },
  ClickedInstall: {},
  SucceededInstall: {},
  FailedInstall: { reason: Schema.String },
  ClickedCancel: {}
})
const PackFormEvents = UiSchema.TaggedEnum({ Closed: {}, Installed: { title: Schema.String } })

/** The fields of one setting. */
const SettingFields = (h: Html.H<typeof PackFormMessage.Type>, s: PackSettingView, typed: Typed) => {
  const at = (field: string) => typed[field] ?? ""
  const typing = (field: string) => ({ value }: { readonly value: string }) => PackFormMessage.Typed({ field, value })
  const box = (field: string, label: string, placeholder = "") =>
    h.input.key(field).attrs({ "aria-label": label, placeholder }).value(at(field)).on("input", typing(field))
  const choice = (field: string, label: string, options: ReadonlyArray<readonly [string, string]>) =>
    h.select.key(field).attr("aria-label", label).value(at(field)).on("change", typing(field)).children(
      options.map(([value, text]) => h.option.key(value).attr("value", value).children(text))
    )
  const hint = `${s.of === undefined ? "every agent of the pack" : s.of}${s.required ? ", needed" : ""}`
  const [first = s.id, ...rest] = fieldsOf(s)
  const fields = s.kind === "model"
    ? [box(first, `${s.label}: provider`, "provider"), box(rest[0] ?? s.id, `${s.label}: model`, "model")]
    : s.kind === "schedule"
    ? [
      choice(first, `${s.label}: repeat`, [["cron", "at set times (cron)"], ["every", "every so often"]]),
      ...(at(first) === "every"
        ? [box(`${s.id}/every`, `${s.label}: every`, "1d")]
        : [
          box(`${s.id}/cron`, `${s.label}: cron`, "0 7 * * 1"),
          box(`${s.id}/timezone`, `${s.label}: timezone`, "Europe/Rome")
        ]),
      choice(`${s.id}/overlap`, `${s.label}: overlap`, [
        ["skip", "skip one that is due while another runs"],
        ["buffer_one", "start one that was due once the other ends"],
        ["allow_all", "start each when it is due"]
      ])
    ]
    : s.type === "boolean"
    ? [choice(s.id, s.label, [...(s.required ? [["", "choose"] as const] : []), ["true", "yes"], ["false", "no"]])]
    : [box(
      s.id,
      s.label,
      s.kind === "address"
        ? "https://api.example.com"
        : s.kind === "key" || s.kind === "hook_secret"
        ? "a secret's name"
        : ""
    )]
  return h.div.key(s.id).class("row", "wrapping").children(
    h.strong(s.label),
    ...fields,
    h.span.class("muted").children(hint)
  )
}

/** One obstacle: what it is, which parts it stands in the way of, and who can take it away. */
const Blocker = <M>(h: Html.H<M>, b: PackBlocker) =>
  h.li.key(`${b.kind} ${b.setting ?? ""} ${b.reason}`).children(
    b.reason,
    b.parts.length > 0 && h.span.class("muted").children(
      ` (${b.parts.map((p) => `${KINDS[p.kind]} ${p.id}`).join(", ")})`
    ),
    h.div.class("muted").children(
      b.kind === "setting"
        ? "Change the setting above."
        : b.solvedBy === "tenant_admin"
        ? "You can solve this in the console."
        : "Whoever runs the platform solves this, in git."
    ),
    b.scopes !== undefined && h.div.class("muted").children(
      "Under this tenant in config/scopes.json, beside what is there: ",
      h.code(b.scopes)
    )
  )

/**
 * Installing a pack: its settings, then what that would do, then the install itself. A changed setting drops the
 * preview, so what is installed is always what was read; the control API refuses if anything else changed meanwhile.
 */
const PackForm = Html.component({
  name: "PackForm",
  props: Schema.Struct({ pack: PackSchema, user: UserSchema }),
  model: Schema.Struct({
    typed: Schema.Record(Schema.String, Schema.String),
    /** Counts the changes, so the preview of settings since changed is not taken for one of these. */
    edit: Schema.Number,
    plan: Schema.NullOr(PackPlanSchema),
    error: Schema.NullOr(Schema.String)
  }),
  message: PackFormMessage,
  events: PackFormEvents
}).make({
  init: ($) => ({ typed: typedFrom($.props.pack.settings), edit: 0, plan: null, error: null }),
  update: {
    Typed: ($, { field, value }) =>
      $.evolve({ typed: (t) => ({ ...t, [field]: value }), edit: (n) => n + 1, plan: null, error: null }),
    ClickedPreview: ($) => {
      const { edit, typed } = $.model
      const { pack } = $.props
      return $.evolve({ plan: null, error: null }).run(
        PlanPack.make({ packId: pack.id, settings: chosen(pack.settings, typed) }).pipe(Command.match({
          onSuccess: (plan) => PackFormMessage.SucceededPlan({ edit, plan }),
          onFailure: (e) => PackFormMessage.FailedPlan({ edit, reason: e.message })
        }))
      )
    },
    SucceededPlan: ($, { edit, plan }) => edit === $.model.edit ? $.evolve({ plan, error: null }) : $.model,
    FailedPlan: ($, { edit, reason }) => edit === $.model.edit ? $.evolve({ error: reason }) : $.model,
    ClickedInstall: ($) => {
      const { plan, typed } = $.model
      const { pack } = $.props
      return plan === null || plan.blockers.length > 0 ? $.model : $.evolve({ error: null }).run(
        InstallPack.make({ packId: pack.id, settings: chosen(pack.settings, typed), plan: plan.hash }).pipe(
          Command.match({
            onSuccess: () => PackFormMessage.SucceededInstall(),
            onFailure: (e) => PackFormMessage.FailedInstall({ reason: e.message })
          })
        )
      )
    },
    SucceededInstall: ($) => $.emit(PackFormEvents.Installed({ title: $.props.pack.title })),
    // What was previewed may no longer be so: it is read again before another try.
    FailedInstall: ($, { reason }) => $.evolve({ plan: null, error: reason }),
    ClickedCancel: ($) => $.emit(PackFormEvents.Closed())
  },
  view: (h, m) => {
    const { pack, user } = h.props
    const { plan } = m
    const installing = h.isRunning(InstallPack)
    return h.div.class("card").attr("aria-label", `install ${pack.id}`).children(
      h.h3(`Install ${pack.title}`),
      pack.origin === "file" && h.p.class("error").children(
        "This pack came from a file: nobody reviewed it in git. Read what its agents and skills are told before you "
          + "install it."
      ),
      pack.settings.length > 0 && h.fieldset.disabled(installing).children(
        h.legend("Settings"),
        ...pack.settings.map((s) => SettingFields(h, s, m.typed))
      ),
      h.div.class("row").children(
        h.button.attr("type", "button").class(plan === null ? "primary" : "").disabled(
          h.isRunning(PlanPack) || installing
        )
          .on("click", PackFormMessage.ClickedPreview()).children("Preview"),
        h.button.attr("type", "button").disabled(installing).on("click", PackFormMessage.ClickedCancel())
          .children("Cancel")
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      plan !== null && h.div.key("plan").attr("aria-label", "preview").children(
        plan.blockers.length > 0 && h.div.key("blockers").attr("aria-label", "in the way").children(
          h.strong(`${counted(plan.blockers.length, "thing")} to solve first`),
          h.ul(plan.blockers.map((b) => Blocker(h, b)))
        ),
        Accordion(
          h,
          { title: "What it adds", hint: summaryOf(plan.parts), open: true },
          h.ul(plan.parts.map((p) =>
            h.li.key(`${p.kind} ${p.id}`).children(
              `${KINDS[p.kind]} ${p.id} `,
              h.span.class("muted").children(`${p.name === p.id ? "" : `${p.name}, `}version ${short(p.version)}`)
            )
          ))
        ),
        plan.texts.length > 0 && Accordion(
          h,
          { title: "What its agents are told", hint: "the instructions of each agent and the text of each skill" },
          ...plan.texts.map((t) =>
            h.div.key(`${t.kind} ${t.id}`).children(
              h.strong(`${KINDS[t.kind]} ${t.id}`),
              h.pre.class("wrap").children(t.text)
            )
          )
        ),
        plan.todo.length > 0 && h.div.key("after").attr("aria-label", "to do after").children(
          h.strong("To do once it is installed"),
          Todo(h, user, plan.todo, false)
        ),
        h.div.class("row", "wrapping").children(
          h.button.attr("type", "button").class("primary").disabled(plan.blockers.length > 0 || installing)
            .on("click", PackFormMessage.ClickedInstall()).children("Install"),
          h.span.class("muted").children(
            plan.blockers.length > 0
              ? "Solve what is in the way, then preview it again."
              : "All of it is added together, or nothing is. No job runs before a manager admits it."
          )
        )
      )
    )
  }
})

// ---- One that may be installed ----

const AvailableMessage = UiSchema.TaggedEnum({
  ClickedOpen: {},
  Closed: {},
  Installed: { title: Schema.String },
  ConfirmedRemove: {},
  SucceededRemove: {},
  Failed: { reason: Schema.String }
})
const AvailableEvents = UiSchema.TaggedEnum({ Installed: { title: Schema.String } })

const uses = (r: PackView["requires"]): ReadonlyArray<string> => [
  ...Object.entries(r.servers).map(([id, tools]) => `catalog server ${id}: ${tools.join(", ")}`),
  ...Object.entries(r.databases).map(([id, queries]) => `data source ${id}: ${queries.join(", ")}`),
  ...r.peers.map((id) => `peer ${id}`),
  ...r.tools.map((t) => `the tool ${t}, from another API`)
]

const AvailableCard = Html.component({
  name: "AvailablePack",
  props: Schema.Struct({
    pack: PackSchema,
    user: UserSchema,
    canInstall: Schema.Boolean,
    installed: Schema.Boolean
  }),
  model: Schema.Struct({ open: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: AvailableMessage,
  events: AvailableEvents
}).make({
  init: () => ({ open: false, error: null }),
  update: {
    ClickedOpen: ($) => $.evolve({ open: true, error: null }),
    Closed: ($) => $.evolve({ open: false }),
    Installed: ($, { title }) => $.evolve({ open: false }).emit(AvailableEvents.Installed({ title })),
    ConfirmedRemove: ($) =>
      $.evolve({ error: null }).run(
        RemovePackFile.make({ packId: $.props.pack.id }).pipe(Command.match({
          onSuccess: () => AvailableMessage.SucceededRemove(),
          onFailure: (e) => AvailableMessage.Failed({ reason: e.message })
        }))
      ),
    SucceededRemove: ($) => $.model,
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { canInstall, installed, pack, user } = h.props
    const needs = uses(pack.requires)
    return h.div.class("card").attr("aria-label", `pack ${pack.id}`).children(
      h.div(h.strong(pack.title), " ", h.span.class("muted").children(`${pack.id} · version ${pack.version}`)),
      h.p.class("lead").children(pack.description),
      h.div.class("muted").children(
        whereFrom(pack.origin),
        pack.uploadedBy !== undefined && `, uploaded by ${pack.uploadedBy} `,
        pack.uploadedAt !== undefined && when(h, pack.uploadedAt),
        ` · content ${short(pack.hash)}`
      ),
      Accordion(
        h,
        { title: "Parts", hint: summaryOf(pack.parts) },
        h.ul(pack.parts.map((p) =>
          h.li.key(`${p.kind} ${p.id}`).children(
            `${KINDS[p.kind]} ${p.id}`,
            p.name !== p.id && h.span.class("muted").children(` ${p.name}`)
          )
        ))
      ),
      needs.length > 0 && Accordion(
        h,
        { title: "Needs", hint: "what it uses and does not bring" },
        h.ul(needs.map((n) => h.li.key(n).children(n)))
      ),
      installed && h.p.class("muted").children("This tenant has it: see it above."),
      canInstall && !m.open && h.div.class("row").children(
        !installed && h.button.key("open").attr("type", "button").on("click", AvailableMessage.ClickedOpen())
          .children("Preview and install"),
        pack.origin === "file" && ConfirmButton(h, {
          key: "remove",
          props: {
            label: "Remove file",
            confirm: "Click again to remove this file",
            busy: h.isRunning(RemovePackFile)
          },
          onEmit: { Confirmed: () => AvailableMessage.ConfirmedRemove() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      // Keyed by the content: a file uploaded again under this id starts the form over.
      // It stays until it is closed, also once the pack is installed: that shows before the install has answered.
      m.open && PackForm(h, {
        key: `form:${pack.hash}`,
        props: { pack, user },
        onEmit: {
          Closed: () => AvailableMessage.Closed(),
          Installed: ({ title }) => AvailableMessage.Installed({ title })
        }
      })
    )
  }
})

// ---- The page ----

const PacksPageMessage = UiSchema.TaggedEnum({
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  SucceededUpload: { id: Schema.String },
  FailedUpload: { reason: Schema.String },
  Installed: { title: Schema.String }
})

export const PacksPage = Html.component({
  name: "PacksPage",
  props: Schema.Struct({ user: UserSchema }),
  model: Schema.Struct({ done: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String) }),
  message: PacksPageMessage,
  queries: { view: { query: GetPacks, args: () => ({}) } }
}).make({
  init: () => ({ done: null, error: null }),
  update: {
    ChoseFiles: ($, { files: [file] }) =>
      file === undefined ? $.model : $.evolve({ done: null, error: null }).run(
        UploadPack.make({ file }).pipe(Command.match({
          onSuccess: ({ id }) => PacksPageMessage.SucceededUpload({ id }),
          onFailure: (e) => PacksPageMessage.FailedUpload({ reason: e.message })
        }))
      ),
    SucceededUpload: ($, { id }) => $.evolve({ done: `Uploaded ${id}. Preview it below before you install it.` }),
    FailedUpload: ($, { reason }) => $.evolve({ error: reason }),
    Installed: ($, { title }) =>
      $.evolve({ done: `Installed ${title}. What is still to do is listed with it.`, error: null })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "Packs",
        "An agent with all it needs, as one: its API, skills, team and jobs. A tenant administrator reads what a pack "
          + "would add, then installs it; a manager still admits each of its jobs before it runs."
      ),
      m.done !== null && h.p.key("done").class("notice").attr("role", "status").children(m.done),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) => {
          const { canInstall } = view
          const { user } = h.props
          return h.div(
            view.installed.length > 0 && h.div.key("installed").children(
              h.h3("Installed"),
              ...view.installed.map((pack) =>
                InstalledCard(h, {
                  key: `installed:${pack.packId}`,
                  props: {
                    pack,
                    labels: Object.fromEntries(
                      (view.packs.find((p) => p.id === pack.packId)?.settings ?? []).map((s) => [s.id, s.label])
                    ),
                    user,
                    canInstall
                  }
                })
              )
            ),
            h.div.key("available").children(
              h.h3("Available"),
              view.packs.length === 0 && h.p.class("muted").children(
                "No pack is available.",
                canInstall ? " Upload one, or have one reviewed into the platform's packs folder." : ""
              ),
              ...view.packs.map((pack) =>
                AvailableCard(h, {
                  key: `pack:${pack.id}`,
                  props: {
                    pack,
                    user,
                    canInstall,
                    installed: view.installed.some((i) => i.packId === pack.id)
                  },
                  onEmit: { Installed: ({ title }) => PacksPageMessage.Installed({ title }) }
                })
              )
            ),
            canInstall && h.div.key("upload").class("card").children(
              h.label(
                "Upload a pack ",
                h.input.attrs({ type: "file", "aria-label": "Pack file", accept: ".zip,application/zip" }).value("")
                  .disabled(h.isRunning(UploadPack))
                  .on("change", ({ files }) => PacksPageMessage.ChoseFiles({ files }))
              ),
              h.p.class("muted").children(
                "A zip of a pack's folder. Only this tenant sees it, and uploading it installs nothing. The same pack "
                  + "uploaded again takes the place of the one before."
              ),
              m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
            )
          )
        }
      })
    )
})
