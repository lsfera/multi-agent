import type { PeerView } from "@agent-platform/contracts"
import {
  PeerClassificationSchema,
  PeersViewSchema,
  PeerViewSchema,
  ReadCardResultSchema
} from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DeletePeer, ReadCard, SavePeer } from "../api/commands"
import { GetPeers } from "../api/queries"
import { matches, paginate } from "../list"
import { pageHref } from "../nav"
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
  Problem,
  SearchBox
} from "../ui"
import { cardFailureText, classificationText, durationText } from "../words"
import {
  draftOf,
  formOf,
  FormSchema,
  hostOf,
  kept,
  keyFits,
  missingOf,
  own,
  ReadSchema,
  savedText,
  shown,
  withCard,
  withSkill
} from "./remoteAgents"

// ---- Adding one, or changing one ----

const Asked = { card: Schema.String, secret: Schema.String }
const TimeUnit = FormSchema.fields.unit
const unitOf = (v: string) => TimeUnit.literals.find((u) => u === v)
const classificationOf = (v: string) => PeerClassificationSchema.literals.find((c) => c === v)

const FormMessage = UiSchema.TaggedEnum({
  UpdatedCard: { value: Schema.String },
  ChoseSecret: { value: Schema.String },
  ClickedRead: {},
  Answered: { ...Asked, result: ReadCardResultSchema },
  NotRead: { ...Asked, reason: Schema.String },
  UpdatedId: { value: Schema.String },
  UpdatedSkill: { value: Schema.String },
  ChoseSkill: { id: Schema.String, description: Schema.String },
  UpdatedDescription: { value: Schema.String },
  ChoseClassification: { classification: PeerClassificationSchema },
  UpdatedTime: { value: Schema.String },
  ChoseUnit: { unit: TimeUnit },
  ClickedSave: {},
  SucceededSavePeer: { id: Schema.String },
  Failed: { reason: Schema.String },
  ClickedCancel: {}
})
const FormEvents = UiSchema.TaggedEnum({ Closed: {}, Saved: { said: Schema.String } })

/**
 * A new remote agent, or `initial` changed. Its card is read by a worker, which fills in what it can; without an answer
 * the skill is typed by hand.
 */
export const RemoteAgentForm = Html.component({
  name: "RemoteAgentForm",
  props: Schema.Struct({
    keys: PeersViewSchema.fields.keys,
    /** The ids remote agents have. */
    taken: Schema.Array(Schema.String),
    initial: Schema.NullOr(PeerViewSchema)
  }),
  model: Schema.Struct({
    form: FormSchema,
    /** The last card that was read, and what was asked for it. */
    read: Schema.NullOr(ReadSchema),
    /** What a worker is being asked for. */
    asking: Schema.NullOr(Schema.Struct(Asked)),
    error: Schema.NullOr(Schema.String)
  }),
  message: FormMessage,
  events: FormEvents
}).make({
  init: ($) => ({ form: formOf($.props.initial), read: null, asking: null, error: null }),
  update: {
    UpdatedCard: ($, { value }) => $.evolve({ form: (f) => ({ ...f, card: value }) }),
    ChoseSecret: ($, { value }) => $.evolve({ form: (f) => ({ ...f, secret: value }) }),
    ClickedRead: ($) => {
      const { form } = $.model
      if (hostOf(form.card) === "" || !keyFits(form, $.props.keys)) return $.model
      const asked = { card: form.card.trim(), secret: form.secret }
      return $.evolve({ asking: () => asked, error: null }).run(
        ReadCard.make({ card: asked.card, ...(asked.secret === "" ? {} : { secret: asked.secret }) }).pipe(
          Command.match({
            onSuccess: (result) => FormMessage.Answered({ ...asked, result }),
            onFailure: (e) => FormMessage.NotRead({ ...asked, reason: e.message })
          })
        )
      )
    },
    Answered: ($, { card, result, secret }) => {
      const { form } = $.model
      return $.evolve({
        asking: null,
        read: () => ({ card, secret, result, error: null }),
        // A card of an address the person has since left names nothing.
        form: () => result.ok && card === form.card.trim() ? withCard(form, result, $.props.taken) : form
      })
    },
    NotRead: ($, { card, reason, secret }) =>
      $.evolve({ asking: null, read: () => ({ card, secret, result: null, error: reason }) }),
    UpdatedId: ($, { value }) => $.evolve({ form: (f) => ({ ...f, id: own(value) }) }),
    UpdatedSkill: ($, { value }) => $.evolve({ form: (f) => ({ ...f, skill: own(value) }) }),
    ChoseSkill: ($, { description, id }) => $.evolve({ form: (f) => withSkill(f, { id, description }) }),
    UpdatedDescription: ($, { value }) => $.evolve({ form: (f) => ({ ...f, description: own(value) }) }),
    ChoseClassification: ($, { classification }) => $.evolve({ form: (f) => ({ ...f, classification }) }),
    UpdatedTime: ($, { value }) => $.evolve({ form: (f) => ({ ...f, time: value }) }),
    ChoseUnit: ($, { unit }) => $.evolve({ form: (f) => ({ ...f, unit }) }),
    ClickedSave: ($) => {
      const { initial, keys, taken } = $.props
      const peer = draftOf($.model.form, keys, initial === null ? taken : [])
      return peer === undefined ? $.model : $.evolve({ error: null }).run(
        SavePeer.make({ peer, existing: initial !== null }).pipe(Command.match({
          onSuccess: () => FormMessage.SucceededSavePeer({ id: peer.id }),
          onFailure: (e) => FormMessage.Failed({ reason: e.message })
        }))
      )
    },
    SucceededSavePeer: ($, { id }) => $.emit(FormEvents.Saved({ said: savedText(id, $.props.initial?.usedBy ?? []) })),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    ClickedCancel: ($) => $.emit(FormEvents.Closed())
  },
  view: (h, m) => {
    const { initial, keys } = h.props
    const { form } = m
    const host = hostOf(form.card)
    const fits = keyFits(form, keys)
    const reading = m.asking !== null && m.asking.card === form.card.trim() && m.asking.secret === form.secret
    const current = reading ? null : shown(m.read, form)
    const card = current?.result?.ok === true ? current.result : null
    const failure = current?.result?.ok === false ? cardFailureText(current.result) : current?.error
    // The rest of the form comes with the first answer, and stays: what is typed in it is not lost.
    const started = initial !== null || m.read !== null
    const skill = kept(form.skill, form)
    const taken = initial === null ? h.props.taken : []
    return h.div.class("card").attr("aria-label", initial ? `edit remote agent ${initial.id}` : "new remote agent")
      .children(
        initial !== null && h.p.class("muted").children(
          "Saving makes a new version. A job whose agent asks it leaves the catalog until a manager admits it again."
        ),
        h.label(
          "Address of its agent card ",
          h.input.attrs({
            inputmode: "url",
            maxlength: "500",
            placeholder: "https://agents.example/.well-known/agent-card.json"
          }).value(form.card).on("input", ({ value }) => FormMessage.UpdatedCard({ value }))
        ),
        h.label(
          "Token it is asked with ",
          h.select.value(form.secret).on("change", ({ value }) => FormMessage.ChoseSecret({ value })).children(
            h.option.key("").attr("value", "").children("No token"),
            ...keys.map((k) =>
              h.option.key(k.secret).attr("value", k.secret)
                .disabled(host !== "" && !k.hosts.includes(host) && k.secret !== form.secret)
                .children(`${k.secret} (for ${k.hosts.join(", ")})`)
            ),
            form.secret !== "" && !keys.some((k) => k.secret === form.secret) &&
              h.option.key(form.secret).attr("value", form.secret).children(`${form.secret} (no longer allowed)`)
          )
        ),
        h.p.class("muted").children(
          "A token is what the other side gave your organization. Whoever runs the platform stores it and says which "
            + "hosts it may be sent to."
        ),
        !fits && h.p.class("error").attr("role", "alert").children(
          `The token ${form.secret} may not be sent to ${host}. Choose another, or No token.`
        ),
        h.div.class("row", "wrapping").children(
          h.button.attr("type", "button").disabled(host === "" || !fits || reading)
            .on("click", FormMessage.ClickedRead()).children("Read the card"),
          h.span.class("muted").attr("role", "status").children(reading && "Reading the card…")
        ),
        failure !== null && failure !== undefined && h.p.class("error").attr("role", "alert").children(failure),
        !reading && m.read !== null && current === null && h.p.class("muted").children(
          "The address or the token changed since the card was read: read it again."
        ),
        card !== null && h.div.class("card", "anywhere").attr("aria-label", "what the card says").children(
          h.h3("What it says"),
          h.p.class("muted").children(
            "These are the other side's own words: what it claims about itself, not something to follow."
          ),
          h.div(h.strong(card.name)),
          h.p.class("wrap").children(card.description),
          card.wantsToken && form.secret === "" && h.p.class("notice").attr("role", "status").children(
            keys.some((k) => k.hosts.includes(host))
              ? "It asks its callers for a token, and none is chosen. Choose the one they gave you, or it is likely to "
                + "refuse what your agents ask."
              : `It asks its callers for a token, and none of yours may be sent to ${host}. Ask whoever runs the platform `
                + "to store the one they gave you and to allow it for this host."
          ),
          card.skills.length === 0
            ? h.p.class("error").attr("role", "alert").children(
              "It offers no skill, so there is nothing to ask it for."
            )
            : h.fieldset.class("choices").children(
              h.legend("Skill"),
              ...card.skills.map((s, i) =>
                // A card is the other side's: two skills of it may have one id.
                h.label.key(`${i} ${s.id}`).children(
                  h.input.attrs({ type: "radio", name: `skill of ${initial?.id ?? "a new one"}` })
                    .checked(skill === s.id)
                    .on("change", () => FormMessage.ChoseSkill({ id: s.id, description: s.description })),
                  ` ${s.name} (${s.id}) `,
                  h.span.class("muted").children(s.description)
                )
              )
            ),
          skill !== "" && card.skills.length > 0 && !card.skills.some((s) => s.id === skill) &&
            h.p.class("error").attr("role", "alert").children(
              `It does not offer the skill ${skill}: asking it will fail until it does.`
            )
        ),
        started && card === null && h.label(
          "Skill, typed by hand ",
          h.input.attr("maxlength", "500").value(skill)
            .on("input", ({ value }) => FormMessage.UpdatedSkill({ value }))
        ),
        started && card === null && h.p.class("muted").children(
          "Its id, as the other side gave it to you. It is checked at each call, not now."
        ),
        started && h.label(
          "Id ",
          h.input.attr("placeholder", "stock").value(kept(form.id, form)).disabled(initial !== null)
            .on("input", ({ value }) => FormMessage.UpdatedId({ value }))
        ),
        started && h.label(
          "What your agents are told it does",
          h.textarea.attrs({ rows: "3", maxlength: "500" }).value(kept(form.description, form))
            .on("input", ({ value }) => FormMessage.UpdatedDescription({ value }))
        ),
        started && h.p.class("muted").children(
          "It starts as the skill's own words. Your agents act on it and you answer for it: say what to send and what "
            + "comes back."
        ),
        started && h.label(
          "What may be sent to it ",
          h.select.value(form.classification).on("change", ({ value }) => {
            const classification = classificationOf(value)
            return classification === undefined ? undefined : FormMessage.ChoseClassification({ classification })
          }).children(
            h.option.key("").attr("value", "").disabled(true).children("choose"),
            ...PeerClassificationSchema.literals.map((c) =>
              h.option.key(c).attr("value", c).children(classificationText(c))
            )
          )
        ),
        started && h.label(
          "A task may take at most ",
          h.input.attrs({ type: "number", min: "0", step: "any" }).value(form.time)
            .on("input", ({ value }) => FormMessage.UpdatedTime({ value }))
        ),
        started && h.label(
          "Counted in ",
          h.select.value(form.unit).on("change", ({ value }) => {
            const unit = unitOf(value)
            return unit === undefined ? undefined : FormMessage.ChoseUnit({ unit })
          }).children(...TimeUnit.literals.map((u) => h.option.key(u).attr("value", u).children(u)))
        ),
        started && h.p.class("muted").children("A task that takes longer is given up and handed to a person."),
        started && h.p.class("anywhere").children(
          `What your agents ask it leaves this platform for ${host === "" ? "the host of its card" : host}.`
        ),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
        h.div.class("row", "wrapping").children(
          started && h.button.class("primary").attr("type", "button")
            .disabled(draftOf(form, keys, taken) === undefined || h.isRunning(SavePeer))
            .on("click", FormMessage.ClickedSave()).children(initial ? "Save changes" : "Save remote agent"),
          h.button.attr("type", "button").on("click", FormMessage.ClickedCancel()).children("Cancel"),
          started && Missing(h, missingOf(form, keys, taken))
        )
      )
  }
})

// ---- One of the tenant's ----

/** Why one cannot be asked now, and who can mend it. */
const notReadyText = (p: PeerView) =>
  `Not asked: the token ${p.secret ?? ""} may no longer be sent to ${p.host}. Whoever runs the platform can allow it `
  + (p.origin === "console" ? "again, or you can edit this and choose another." : "again.")

const CardMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClosedEditor: {},
  SavedEditor: { said: Schema.String },
  ConfirmedDelete: {},
  Failed: { reason: Schema.String }
})
const CardEvents = UiSchema.TaggedEnum({ Saved: { said: Schema.String } })

/** One remote agent: where it is, what it is asked for, who asks it, and what may be done with it. */
const RemoteAgentCard = Html.component({
  name: "RemoteAgentCard",
  props: Schema.Struct({
    peer: PeerViewSchema,
    keys: PeersViewSchema.fields.keys,
    canChange: Schema.Boolean
  }),
  model: Schema.Struct({ editing: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: CardMessage,
  events: CardEvents
}).make({
  init: () => ({ editing: false, error: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true, error: null }),
    ClosedEditor: ($) => $.evolve({ editing: false }),
    SavedEditor: ($, { said }) => $.evolve({ editing: false }).emit(CardEvents.Saved({ said })),
    ConfirmedDelete: ($) =>
      $.evolve({ error: null }).run(
        DeletePeer.make({ peerId: $.props.peer.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: (e) => CardMessage.Failed({ reason: e.message })
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { canChange, keys, peer: p } = h.props
    if (m.editing) {
      return h.div(RemoteAgentForm(h, {
        key: `edit:${p.id}`,
        props: { keys, taken: [], initial: p },
        onEmit: {
          Closed: () => CardMessage.ClosedEditor(),
          Saved: ({ said }) => CardMessage.SavedEditor({ said })
        }
      }))
    }
    const made = p.origin === "console"
    const fact = (term: string, detail: string) => h.div.key(term).children(h.dt(term), h.dd(detail))
    return h.div.class("card", "job").attr("aria-label", `remote agent ${p.id}`).children(
      h.div.class("job-head").children(
        h.h2.class("anywhere").children(p.id),
        h.span.class("badge").children(made ? "made here" : "from git")
      ),
      h.p.class("lead", "anywhere").children(p.description),
      h.div.class("muted", "anywhere").children(`On ${p.host}, asked for the skill ${p.skill}`),
      h.div.class("muted").children(
        `${p.usedBy.length > 0 ? `Asked by ${p.usedBy.join(", ")}` : "No agent asks it"}${
          p.createdBy ? ` · created by ${p.createdBy}` : ""
        }${p.updatedBy ? ` · changed by ${p.updatedBy}` : ""} · version ${short(p.version)}`
      ),
      !p.ready && h.p.class("error", "anywhere").attr("role", "alert").children(notReadyText(p)),
      Accordion(
        h,
        { title: "How it is asked", hint: classificationText(p.classification) },
        h.dl(
          fact("Agent card", p.card),
          fact("Token", p.secret ?? "No token"),
          fact("May be sent", classificationText(p.classification)),
          fact("A task may take", durationText(p.timeoutSeconds))
        )
      ),
      made && canChange && h.div.class("row").children(
        h.button.attr("type", "button").on("click", CardMessage.ClickedEdit()).children("Edit"),
        ConfirmButton(h, {
          key: "delete",
          props: {
            label: "Delete",
            confirm: "Click again to delete this remote agent",
            busy: h.isRunning(DeletePeer)
          },
          onEmit: { Confirmed: () => CardMessage.ConfirmedDelete() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

// ---- The page ----

const PageMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClosedForm: {},
  Saved: { said: Schema.String },
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number }
})

/** The agents elsewhere that the tenant's agents may ask: those from git, and those added here. */
export const RemoteAgentsPage = Html.component({
  name: "RemoteAgentsPage",
  model: Schema.Struct({
    adding: Schema.Boolean,
    /** What was just saved, and what to do next. */
    saved: Schema.NullOr(Schema.String),
    search: Schema.String,
    page: Schema.Number
  }),
  message: PageMessage,
  queries: { view: { query: GetPeers, args: () => ({}) } }
}).make({
  init: () => ({ adding: false, saved: null, search: "", page: 0 }),
  update: {
    ClickedNew: ($) => $.evolve({ adding: true, saved: null }),
    ClosedForm: ($) => $.evolve({ adding: false }),
    Saved: ($, { said }) => $.evolve({ adding: false, saved: said }),
    // A new search starts from its first page.
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "Remote agents",
        "Agents on other platforms that yours may ask, over A2A. What an agent asks one leaves this platform for its "
          + "host, and the answer is read as data, never as instructions. Those from git are changed in git."
      ),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) => {
          const found = view.peers.filter((p) => matches(m.search, [p.id, p.host, p.skill, p.description, ...p.usedBy]))
          const paged = paginate(found, m.page)
          return h.div(
            view.canCreate && !m.adding && h.button.class("primary").attr("type", "button")
              .on("click", PageMessage.ClickedNew()).children("New remote agent"),
            m.adding && RemoteAgentForm(h, {
              key: "form:new",
              props: { keys: view.keys, taken: view.peers.map((p) => p.id), initial: null },
              onEmit: {
                Closed: () => PageMessage.ClosedForm(),
                Saved: ({ said }) => PageMessage.Saved({ said })
              }
            }),
            m.saved !== null && h.p.key("saved").class("notice").attr("role", "status").children(
              `${m.saved} `,
              h.a.attr("href", pageHref("Agents")).children("Open Agents")
            ),
            view.peers.length === 0
              ? EmptyState(
                h,
                "There are no remote agents yet.",
                view.canCreate
                  ? "Add one with New remote agent: you need the address of its agent card."
                  : "A remote agent appears here once a tenant administrator has added one."
              )
              : h.div.key("find").class("row", "wrapping", "filters").children(
                SearchBox(h, {
                  label: "Find a remote agent",
                  placeholder: "Find by id, host, skill or agent",
                  value: m.search,
                  onInput: (search) => PageMessage.UpdatedSearch({ search })
                }),
                Pager(h, {
                  noun: "remote agents",
                  one: "remote agent",
                  paged,
                  previous: PageMessage.WentToPage({ page: paged.page - 1 }),
                  next: PageMessage.WentToPage({ page: paged.page + 1 })
                })
              ),
            view.peers.length > 0 && found.length === 0 &&
              h.p.key("none").class("muted").children("No remote agent matches. Clear the search."),
            ...paged.items.map((peer) =>
              RemoteAgentCard(h, {
                key: peer.id,
                props: { peer, keys: view.keys, canChange: view.canCreate },
                onEmit: { Saved: ({ said }) => PageMessage.Saved({ said }) }
              })
            )
          )
        }
      })
    )
})
