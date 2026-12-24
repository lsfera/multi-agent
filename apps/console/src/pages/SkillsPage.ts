import { SkillViewSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DeleteSkill, SaveSkill } from "../api/commands"
import { GetDefinitions } from "../api/queries"
import { DEFAULT_SKILL_TEXT } from "../forms"
import { matches, paginate } from "../list"
import { short } from "../short"
import {
  Accordion,
  ConfirmButton,
  EmptyState,
  failureText,
  Loading,
  Missing,
  PageHeader,
  Pager,
  PartOfPack,
  Problem,
  SearchBox
} from "../ui"
import { firstLine } from "../words"

/** Text a person wrote: the template as it stands says nothing an agent could follow. */
const written = (text: string) => text.trim() !== "" && text.trim() !== DEFAULT_SKILL_TEXT.trim()

const SkillFormMessage = UiSchema.TaggedEnum({
  UpdatedId: { value: Schema.String },
  UpdatedDescription: { value: Schema.String },
  UpdatedText: { value: Schema.String },
  ClickedSave: {},
  SucceededSaveSkill: {},
  Failed: { reason: Schema.String },
  ClickedCancel: {}
})
const SkillFormEvents = UiSchema.TaggedEnum({ Closed: {} })

/** A new skill, or `initial` changed: saving that makes a new version, and whatever admitted the old one is stale. */
const SkillForm = Html.component({
  name: "SkillForm",
  props: Schema.Struct({ initial: Schema.NullOr(SkillViewSchema) }),
  model: Schema.Struct({
    id: Schema.String,
    description: Schema.String,
    text: Schema.String,
    error: Schema.NullOr(Schema.String)
  }),
  message: SkillFormMessage,
  events: SkillFormEvents
}).make({
  init: ($) => ({
    id: $.props.initial?.id ?? "",
    description: $.props.initial?.description ?? "",
    text: $.props.initial?.text ?? DEFAULT_SKILL_TEXT,
    error: null
  }),
  update: {
    UpdatedId: ($, { value }) => $.evolve({ id: value }),
    UpdatedDescription: ($, { value }) => $.evolve({ description: value }),
    UpdatedText: ($, { value }) => $.evolve({ text: value }),
    ClickedSave: ($) => {
      const { description, id, text } = $.model
      return !id || !description.trim() || !written(text) ? $.model : $.evolve({ error: null }).run(
        SaveSkill.make({ skill: { id, description, text }, existing: $.props.initial !== null }).pipe(Command.match({
          onSuccess: () => SkillFormMessage.SucceededSaveSkill(),
          onFailure: (e) => SkillFormMessage.Failed({ reason: e.message })
        }))
      )
    },
    SucceededSaveSkill: ($) => $.emit(SkillFormEvents.Closed()),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    ClickedCancel: ($) => $.emit(SkillFormEvents.Closed())
  },
  view: (h, m) => {
    const { initial } = h.props
    const complete = m.id !== "" && m.description.trim() !== "" && written(m.text)
    return h.div.class("card").attr("aria-label", initial ? `edit skill ${initial.id}` : "new skill").children(
      initial !== null && h.p.class("muted").children(
        "Saving makes a new version. A job whose agent reads this skill leaves the catalog until a manager admits it "
          + "again."
      ),
      h.label(
        "Id ",
        h.input.attr("placeholder", "refunds").value(m.id).disabled(initial !== null)
          .on("input", ({ value }) => SkillFormMessage.UpdatedId({ value }))
      ),
      h.label(
        "When to read it ",
        h.input.attrs({ maxlength: "500", placeholder: "Charged twice, or money asked back" }).class("grow")
          .value(m.description).on("input", ({ value }) => SkillFormMessage.UpdatedDescription({ value }))
      ),
      h.label(
        "Instructions",
        h.textarea.attr("rows", "10").value(m.text)
          .on("input", ({ value }) => SkillFormMessage.UpdatedText({ value }))
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      h.div.class("row", "wrapping").children(
        h.button.class("primary").attr("type", "button").disabled(!complete || h.isRunning(SaveSkill))
          .on("click", SkillFormMessage.ClickedSave()).children(initial ? "Save changes" : "Save skill"),
        h.button.attr("type", "button").on("click", SkillFormMessage.ClickedCancel()).children("Cancel"),
        Missing(h, [
          !m.id && "an id",
          !m.description.trim() && "when to read it",
          !written(m.text) && "your own instructions"
        ])
      )
    )
  }
})

const SkillCardMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClosedEditor: {},
  ConfirmedDelete: {},
  Failed: { reason: Schema.String }
})

/** One skill: what it says, who reads it, and what may be done with it. */
const SkillCard = Html.component({
  name: "SkillCard",
  props: Schema.Struct({ skill: SkillViewSchema, canChange: Schema.Boolean }),
  model: Schema.Struct({ editing: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: SkillCardMessage
}).make({
  init: () => ({ editing: false, error: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true, error: null }),
    ClosedEditor: ($) => $.evolve({ editing: false }),
    ConfirmedDelete: ($) =>
      $.evolve({ error: null }).run(
        DeleteSkill.make({ skillId: $.props.skill.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: (e) => SkillCardMessage.Failed({ reason: e.message })
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { canChange, skill: s } = h.props
    if (m.editing) {
      return h.div(SkillForm(h, {
        key: `edit:${s.id}`,
        props: { initial: s },
        onEmit: { Closed: () => SkillCardMessage.ClosedEditor() }
      }))
    }
    const made = s.origin === "console"
    return h.div.class("card", "job").attr("aria-label", `skill ${s.id}`).children(
      h.div.class("job-head").children(
        h.h2(s.id),
        h.span.class("badge").children(made ? "made here" : "from git")
      ),
      h.p.class("lead").children(s.description),
      h.div.class("muted").children(
        `${s.usedBy.length > 0 ? `Read by ${s.usedBy.join(", ")}` : "No agent reads it"}${
          s.createdBy ? ` · created by ${s.createdBy}` : ""
        }${s.updatedBy ? ` · changed by ${s.updatedBy}` : ""} · version ${short(s.version)}`
      ),
      Accordion(h, { title: "Instructions", hint: firstLine(s.text) }, h.div.class("wrap", "long").children(s.text)),
      s.pack !== undefined && PartOfPack(h, s.pack),
      made && canChange && s.pack === undefined && h.div.class("row").children(
        h.button.attr("type", "button").on("click", SkillCardMessage.ClickedEdit()).children("Edit"),
        ConfirmButton(h, {
          key: "delete",
          props: { label: "Delete", confirm: "Click again to delete this skill", busy: h.isRunning(DeleteSkill) },
          onEmit: { Confirmed: () => SkillCardMessage.ConfirmedDelete() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

const SkillsPageMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClosedForm: {},
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number }
})

/** The tenant's skills: those from git, read here, and those written here. */
export const SkillsPage = Html.component({
  name: "SkillsPage",
  model: Schema.Struct({ adding: Schema.Boolean, search: Schema.String, page: Schema.Number }),
  message: SkillsPageMessage,
  queries: { view: { query: GetDefinitions, args: () => ({}) } }
}).make({
  init: () => ({ adding: false, search: "", page: 0 }),
  update: {
    ClickedNew: ($) => $.evolve({ adding: true }),
    ClosedForm: ($) => $.evolve({ adding: false }),
    // A new search starts from its first page.
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "Skills",
        "A skill is instructions an agent reads when it needs them: it sees each skill's name and when to read it. "
          + "What a skill says is followed, so write it as you would instructions. It gives no tool and changes no "
          + "rule. Skills from git are changed in git."
      ),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) => {
          const found = view.skills.filter((s) => matches(m.search, [s.id, s.description, s.text, ...s.usedBy]))
          const paged = paginate(found, m.page)
          return h.div(
            view.canCreate && !m.adding && h.button.class("primary").attr("type", "button")
              .on("click", SkillsPageMessage.ClickedNew()).children("New skill"),
            m.adding && SkillForm(h, {
              key: "form:new",
              props: { initial: null },
              onEmit: { Closed: () => SkillsPageMessage.ClosedForm() }
            }),
            view.skills.length === 0
              ? EmptyState(
                h,
                "There are no skills yet.",
                view.canCreate
                  ? "Write one for a rule several agents follow, and choose it in each agent."
                  : "A skill appears here once a tenant administrator has written one."
              )
              : h.div.key("find").class("row", "wrapping", "filters").children(
                SearchBox(h, {
                  label: "Find a skill",
                  placeholder: "Find by name, text or agent",
                  value: m.search,
                  onInput: (search) => SkillsPageMessage.UpdatedSearch({ search })
                }),
                Pager(h, {
                  noun: "skills",
                  one: "skill",
                  paged,
                  previous: SkillsPageMessage.WentToPage({ page: paged.page - 1 }),
                  next: SkillsPageMessage.WentToPage({ page: paged.page + 1 })
                })
              ),
            view.skills.length > 0 && found.length === 0 &&
              h.p.key("none").class("muted").children("No skill matches. Clear the search."),
            ...paged.items.map((skill) => SkillCard(h, { key: skill.id, props: { skill, canChange: view.canCreate } }))
          )
        }
      })
    )
})
