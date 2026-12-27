import type { RunDetail, User } from "@agent-platform/contracts"
import { JobViewSchema, UserSchema } from "@agent-platform/contracts"
import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Decide, EndChat, RunJob, SayInChat } from "../api/commands"
import { GetJobs, GetRun, GetRuns } from "../api/queries"
import { Divider } from "../divider"
import { FIRST_MESSAGE } from "../forms"
import {
  ChatLayout,
  DEFAULT_LAYOUT,
  isDefault,
  KeepLayout,
  keptLayout,
  maximised,
  Panel,
  SHARE,
  shownIn,
  toggled,
  withShare
} from "../layout"
import { AppRoute, openRun, runHref } from "../routes"
import { isActive, type Item, linked, transcriptOf } from "../run/model"
import { RunRecord } from "../run/RunRecord"
import { notFoundYet } from "../run/RunView"
import { after } from "../time"
import { aria, Badge, EmptyState, failureText, Loading, PageHeader, Problem, when, Within } from "../ui"

// ---- Starting a chat ----

const OpeningMessage = UiSchema.TaggedEnum({
  UpdatedText: { text: Schema.String },
  SubmittedChat: {},
  SucceededRunJob: { runId: Schema.String },
  Failed: { reason: Schema.String },
  Focused: {}
})

const FirstMessage = Html.ref("FirstMessage", "input")

/** A job whose agent talks with a person: its first message starts a chat. */
const Opening = Html.component({
  name: "Opening",
  props: Schema.Struct({ job: JobViewSchema, focus: Schema.Boolean }),
  model: Schema.Struct({ text: Schema.String, error: Schema.NullOr(Schema.String) }),
  message: OpeningMessage
}).make({
  init: ($) => {
    const start = $.set({ text: "", error: null })
    return $.props.focus
      ? start.run(HtmlCommand.focus(FirstMessage.at($.props.job.id), () => OpeningMessage.Focused()))
      : start
  },
  update: {
    UpdatedText: ($, { text }) => $.evolve({ text }),
    SubmittedChat: ($) =>
      // A message left empty is the one its box shows.
      $.evolve({ error: null }).run(
        RunJob.make({ jobId: $.props.job.id, message: $.model.text.trim() || FIRST_MESSAGE }).pipe(Command.match({
          onSuccess: ({ runId }) => OpeningMessage.SucceededRunJob({ runId }),
          onFailure: (e) => OpeningMessage.Failed({ reason: e.message })
        }))
      ),
    SucceededRunJob: ($, { runId }) => $.run(openRun(runId, true)),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    Focused: ($) => $.model
  },
  view: (h, m) => {
    const { job } = h.props
    return h.form.class("card").attr("aria-label", `chat ${job.id}`).on("submit", OpeningMessage.SubmittedChat())
      .children(
        h.strong(job.name),
        job.description !== undefined && job.description !== "" && h.span.class("muted").children(job.description),
        h.div.class("row").children(
          h.input.class("grow").ref(FirstMessage.at(job.id))
            .attrs({ "aria-label": "Your first message", placeholder: FIRST_MESSAGE, maxlength: "4000" })
            .value(m.text).on("input", ({ value }) => OpeningMessage.UpdatedText({ text: value })),
          h.button.class("primary").attr("type", "submit").disabled(h.isRunning(RunJob))
            .children("Start chat")
        ),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
      )
  }
})

/** The jobs this person may talk to, and the chats they had. `job`: the one asked for, which comes first. */
const ChatStart = Html.component({
  name: "ChatStart",
  props: Schema.Struct({ user: UserSchema, job: Schema.NullOr(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    jobs: { query: GetJobs, args: () => ({}) },
    runs: { query: GetRuns, args: () => ({}) }
  }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const user: User = h.props.user
    const jobs = h.queries.jobs
    if (!AsyncResult.isSuccess(jobs)) {
      return h.section(PageHeader(h, "Chat"), AsyncResult.isFailure(jobs) ? Problem(h, failureText(jobs)) : Loading(h))
    }
    const chats = jobs.value.filter((j) => j.chat)
    const mayStart = chats
      .filter((j) =>
        j.manual && j.admission.status === "admitted" &&
        (j.admission.grants?.run ?? []).some((r) => user.roles.includes(r))
      )
      .sort((a, b) => Number(b.id === h.props.job) - Number(a.id === h.props.job))
    const agents = new Set(chats.map((j) => j.agentId))
    const mine = (AsyncResult.isSuccess(h.queries.runs) ? h.queries.runs.value : [])
      .filter((r) => r.requester === user.id && agents.has(r.agentId))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    return h.section(
      PageHeader(
        h,
        "Chat",
        "Talk with an agent. It may ask you questions, and it still stops for an approval before it changes something."
      ),
      mayStart.length === 0 && EmptyState(
        h,
        "There is no agent you may talk to yet.",
        "A job whose agent holds a conversation appears here once a manager has admitted it and let your role run it."
      ),
      ...mayStart.map((job, i) => Opening(h, { key: job.id, props: { job, focus: i === 0 } })),
      mine.length > 0 && h.h2("Your chats"),
      mine.length > 0 && h.table.class("clickable").children(
        h.tbody(mine.map((r) =>
          h.tr.key(r.id).children(
            // The chat's link covers its row, so the whole row opens it.
            h.td(h.a.class("row-link").attr("href", runHref(r.id, true)).children(when(h, r.startedAt, r.id))),
            h.td(r.agentId),
            h.td(Badge(h, r.status))
          )
        ))
      )
    )
  }
})

// ---- A chat ----

const SaidRow = Html.ref("SaidRow", "li")
const Split = Html.ref("Split", "div")

const ChatRunMessage = UiSchema.TaggedEnum({
  WaitedForRun: {},
  Grew: { last: Schema.String },
  Scrolled: {},
  UpdatedText: { text: Schema.String },
  SubmittedMessage: {},
  SucceededSay: {},
  ClickedEnd: {},
  Decided: { approvalId: Schema.String, approved: Schema.Boolean },
  Failed: { reason: Schema.String },
  ToggledPanel: { panel: Panel },
  ClickedMaximise: { panel: Schema.Literals(["chat", "run"]) },
  ClickedRestore: {},
  TookDivider: { x: Schema.Number },
  MeasuredSplit: { x: Schema.Number, left: Schema.Number, width: Schema.Number },
  MovedDivider: { x: Schema.Number },
  DroppedDivider: {},
  ChoseShare: { share: Schema.Number }
})
type ChatRunMessage = typeof ChatRunMessage.Type

/** A run is known once its worker has reported it, a moment after it is started: only a long silence is an error. */
const PATIENCE = "10 seconds"

/** Text with its web addresses as links, each shown in full so it is plain where it leads. */
const Linked = (h: Html.H<ChatRunMessage>, text: string) =>
  linked(text).map((p) => {
    const shown = p.href !== undefined
      ? h.a.attrs({ href: p.href, target: "_blank", rel: "noreferrer noopener" }).children(p.text)
      : p.text
    return p.strong === true ? h.strong(shown) : h.span(shown)
  })

const said = (h: Html.H<ChatRunMessage>, item: Item, runActive: boolean, deciding: boolean) => {
  switch (item.type) {
    case "user":
    case "agent":
      return h.p.class("bubble", "wrap").children(...Linked(h, item.text))
    case "chose":
      return h.span.class("muted").children(`Agent chose tool: ${item.tool}`)
    case "tool":
      return h.span.class("muted").children(
        item.state === "running"
          ? `Running ${item.tool}…`
          : item.state === "done"
          ? `✓ ${item.tool} done`
          : item.state === "failed"
          ? `✕ ${item.tool} failed`
          : `${item.tool}: no answer was recorded`
      )
    case "approval": {
      const a = item.approval
      const pending = a?.status === "pending" && runActive
      return h.div.class("card", "confirm").children(
        h.strong(`Agent is ready to run the tool: ${item.tool}`),
        h.pre.class("json").children(JSON.stringify(item.args, null, 2)),
        pending && a.canDecide === true && h.span("Please confirm to proceed."),
        pending && a.canDecide === true && h.div.class("row").children(
          h.button.class("primary").attr("type", "button").disabled(deciding)
            .on("click", ChatRunMessage.Decided({ approvalId: a.id, approved: true })).children("Confirm"),
          h.button.attr("type", "button").disabled(deciding)
            .on("click", ChatRunMessage.Decided({ approvalId: a.id, approved: false })).children("Reject")
        ),
        pending && a.canDecide !== true && h.span.class("muted").children(
          "You cannot approve this. Someone else with the approver role can, on the Approvals page."
        ),
        a?.status === "approved" && h.span.class("muted").children(`Confirmed by ${a.decidedBy ?? ""}`),
        a?.status === "rejected" && h.span.class("muted").children(`Rejected by ${a.decidedBy ?? ""}`),
        a?.status === "pending" && !runActive && h.span.class("muted").children("Nobody confirmed it: it was not run.")
      )
    }
    case "held":
      return h.div.class("card", "confirm").children(
        h.strong(`This is a trial: it stops here, before ${item.tool}`),
        h.pre.class("json").children(JSON.stringify(item.args, null, 2)),
        h.span.class("muted").children(
          "That is what it would have sent. Nothing was sent, and nobody was asked to approve."
        )
      )
    case "problem":
      return h.p.class("error").children(item.text)
    case "answer":
      return h.div.class("bubble").children(
        Object.entries(item.output).map(([k, v]) =>
          h.p.key(k).class("wrap").children(h.span.class("muted").children(`${k}:`), " ", ...Linked(h, String(v)))
        )
      )
    case "ended":
      return h.span.class("muted").children(`Chat ended: ${item.outcome.replaceAll("_", " ")}`)
  }
}

const PANELS: ReadonlyArray<readonly [panel: Panel, name: string, what: string]> = [
  ["menu", "Menu", "the menu, on the left"],
  ["chat", "Chat", "the chat"],
  ["run", "Run", "what the run does, on the right"]
]

/** The way back, and what is on the page. */
const layoutBar = (h: Html.H<ChatRunMessage>, layout: ChatLayout, asFirst: boolean) => {
  const shown = shownIn(layout)
  return h.div.class("row", "chat-bar").children(
    h.a.class("button").attr("href", AppRoute.Chat.href()).children("← Chats"),
    h.div.class("row").attrs({ role: "group", "aria-label": "Layout" }).children(
      PANELS.map(([panel, name, what]) =>
        h.button.key(panel).class("tab", shown[panel] && "active", panel === "menu" && "wide-only")
          .attrs({
            type: "button",
            "aria-pressed": aria(shown[panel]),
            title: `${shown[panel] ? "Hide" : "Show"} ${what}`
          })
          .on("click", ChatRunMessage.ToggledPanel({ panel })).children(name)
      ),
      (["chat", "run"] as const).map((panel) =>
        h.button.key(`maximise ${panel}`).class("tab", layout.alone === panel && "active", "wide-only")
          .attrs({ type: "button", "aria-pressed": aria(layout.alone === panel) })
          .on("click", ChatRunMessage.ClickedMaximise({ panel }))
          .children(panel === "chat" ? "Maximise chat" : "Maximise run")
      ),
      h.button.key("restore").attr("type", "button").disabled(asFirst)
        .on("click", ChatRunMessage.ClickedRestore()).children("Restore layout")
    )
  )
}

/** How wide it is, in pixels (styles.css: 1.2rem). */
const DIVIDER = 19

const ChatEvents = UiSchema.TaggedEnum({
  /** The layout is as it first was. The menu's own is not this page's: whoever holds it puts it back. */
  RestoredLayout: {}
})

/** Talking with an agent on the left, what the run is doing on the right. */
const ChatRun = Html.component({
  name: "ChatRun",
  props: Schema.Struct({ id: Schema.String, menuChanged: Schema.Boolean }),
  model: Schema.Struct({
    late: Schema.Boolean,
    text: Schema.String,
    /** The question just answered: nothing more can be said to it, even before the run says so. */
    sent: Schema.NullOr(Schema.Number),
    error: Schema.NullOr(Schema.String),
    layout: ChatLayout,
    /** The divider is held: from where on the page the chat's width counts, and what is all of it (0: not known yet). */
    held: Schema.NullOr(Schema.Struct({ from: Schema.Number, width: Schema.Number }))
  }),
  message: ChatRunMessage,
  events: ChatEvents,
  queries: { run: { query: GetRun, args: ({ props }) => ({ id: props.id }) } }
}).make({
  init: () => ({ late: false, text: "", sent: null, error: null, layout: keptLayout(), held: null }),
  update: {
    WaitedForRun: ($) => $.evolve({ late: true }),
    // The newest is at the end of the list: a card waiting to be confirmed must not be hidden below it.
    Grew: ($, { last }) =>
      $.run(HtmlCommand.scrollIntoView(SaidRow.at(last), () => ChatRunMessage.Scrolled(), { block: "nearest" })),
    Scrolled: ($) => $.model,
    UpdatedText: ($, { text }) => $.evolve({ text }),
    SubmittedMessage: ($) => {
      const run = $.queries.run
      const question = AsyncResult.isSuccess(run) ? run.value.reply?.question : undefined
      const text = $.model.text.trim()
      if (question === undefined || text === "" || $.model.sent === question) return $.model
      return $.evolve({ sent: question, error: null }).run(
        SayInChat.make({ runId: $.props.id, text, question }).pipe(Command.match({
          onSuccess: () => ChatRunMessage.SucceededSay(),
          onFailure: (e) => ChatRunMessage.Failed({ reason: e.message })
        }))
      )
    },
    SucceededSay: ($) => $.evolve({ text: "" }),
    ClickedEnd: ($) =>
      $.evolve({ error: null }).run(
        EndChat.make({ runId: $.props.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: (e) => ChatRunMessage.Failed({ reason: e.message })
        }))
      ),
    Decided: ($, { approvalId, approved }) =>
      $.evolve({ error: null }).run(
        Decide.make({ approvalId, approved }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: (e) =>
            ChatRunMessage.Failed({ reason: e.status === 403 ? "You may not decide this request." : e.message })
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason, sent: null }),
    ToggledPanel: ($, { panel }) => {
      const layout = toggled($.model.layout, panel)
      return $.evolve({ layout }).run(KeepLayout.make({ layout }))
    },
    ClickedMaximise: ($, { panel }) => {
      const layout = maximised($.model.layout, panel)
      return $.evolve({ layout }).run(KeepLayout.make({ layout }))
    },
    ClickedRestore: ($) =>
      $.evolve({ layout: DEFAULT_LAYOUT }).run(KeepLayout.make({ layout: DEFAULT_LAYOUT }))
        .emit(ChatEvents.RestoredLayout()),
    TookDivider: ($, { x }) =>
      $.evolve({ held: { from: 0, width: 0 } }).run(
        HtmlCommand.measure(Split, (rect) =>
          Option.match(rect, {
            onNone: () => ChatRunMessage.DroppedDivider(),
            onSome: ({ left, width }) => ChatRunMessage.MeasuredSplit({ x, left, width })
          }))
      ),
    // Let go before it was measured: it is not held any more.
    MeasuredSplit: ($, { left, width, x }) => {
      if ($.model.held === null) return $.model
      // Where on the divider it was taken stays under the pointer, so nothing jumps at the first move.
      const taken = x - left - width * $.model.layout.share / 100
      return $.evolve({ held: { from: left + (taken >= 0 && taken <= DIVIDER ? taken : DIVIDER / 2), width } })
    },
    MovedDivider: ($, { x }) => {
      const { held, layout } = $.model
      if (held === null || held.width === 0) return $.model
      return $.evolve({ layout: withShare(layout, (x - held.from) / held.width * 100) })
    },
    DroppedDivider: ($) => $.evolve({ held: null }).run(KeepLayout.make({ layout: $.model.layout })),
    ChoseShare: ($, { share }) => {
      const layout = withShare($.model.layout, share)
      return $.evolve({ layout }).run(KeepLayout.make({ layout }))
    }
  },
  subscriptions: ({ model, queries }) => {
    const run = queries.run
    const items = AsyncResult.isSuccess(run) ? transcriptOf(run.value) : []
    const last = items.at(-1)?.id
    return [
      !model.late && Subscription.make(
        "patience",
        Stream.fromEffect(Effect.as(Effect.sleep(PATIENCE), ChatRunMessage.WaitedForRun()))
      ),
      last !== undefined && AsyncResult.isSuccess(run) && Subscription.make(
        "follow",
        // Also when the chat is shown again: it comes back at its top.
        `${items.length}:${run.value.run.status}:${shownIn(model.layout).chat}`,
        () => Stream.make(ChatRunMessage.Grew({ last }))
      )
    ]
  },
  view: (h, m) => {
    const result = h.queries.run
    const detail: RunDetail | undefined = AsyncResult.isSuccess(result) ? result.value : undefined
    const shown = shownIn(m.layout)
    return h.section.class("chat-page", !shown.menu && "no-menu").children(
      layoutBar(h, m.layout, isDefault(m.layout) && !h.props.menuChanged),
      h.div.ref(Split)
        .class("chat-split", !shown.chat && "no-chat", !shown.run && "no-run")
        .style({ "--chat": `${m.layout.share}%` })
        .children(
          h.div.class("chat").children(
            detail === undefined
              ? h.p.class("muted").attr("role", "status").children(
                "Starting the chat…",
                AsyncResult.isFailure(result) && (m.late || !notFoundYet(result)) ? ` ${failureText(result)}` : ""
              )
              : conversation(h, detail, m, h.isRunning(SayInChat) || h.isRunning(Decide) || h.isRunning(EndChat))
          ),
          Divider(h, {
            key: "divider",
            props: {
              label: "Width of the chat",
              value: m.layout.share,
              ...SHARE,
              step: 2
            },
            onEmit: {
              Taken: ({ at }) => ChatRunMessage.TookDivider({ x: at }),
              Moved: ({ at }) => ChatRunMessage.MovedDivider({ x: at }),
              Dropped: () => ChatRunMessage.DroppedDivider(),
              Chosen: ({ value }) => ChatRunMessage.ChoseShare({ share: value }),
              Restored: () => ChatRunMessage.ChoseShare({ share: DEFAULT_LAYOUT.share })
            }
          }),
          h.div.class("chat-run").children(
            detail !== undefined && RunRecord(h, { key: detail.run.id, props: { detail } })
          )
        )
    )
  }
})

const conversation = (
  h: Html.H<ChatRunMessage>,
  detail: RunDetail,
  m: { readonly text: string; readonly sent: number | null; readonly error: string | null },
  busy: boolean
) => {
  const { reply, run } = detail
  const items = transcriptOf(detail)
  const active = isActive(run)
  const question = reply?.question
  const canSay = question !== undefined && m.sent !== question
  const asked = detail.events.find((e) => e.kind === "message" && e.from === "agent" && e.step === question)
  const waiting = run.status === "queued"
    ? "Waiting for its turn: others are at work"
    : run.status === "waiting_approval"
    ? "Waiting for an approval"
    : run.status === "waiting_input" && !reply
    ? "Waiting for the person who started this chat"
    : "The agent is working…"
  return h.div.class("conversation").children(
    h.ol.class("transcript").attr("aria-live", "polite").children(
      items.map((item) =>
        h.li.key(item.id).ref(SaidRow.at(item.id)).class("said", `said-${item.type}`).children(
          said(h, item, active, busy)
        )
      )
    ),
    m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
    canSay && asked?.kind === "message" && asked.waitMs !== undefined && h.p.class("muted").children(
      "If you do not answer ",
      Within(h, { key: `time to answer ${question}`, props: { iso: after(asked.ts, asked.waitMs) } }),
      ", the chat ends."
    ),
    active
      ? h.form.class("row").on("submit", ChatRunMessage.SubmittedMessage()).children(
        h.input.class("grow")
          .attrs({ "aria-label": "Your message", placeholder: canSay ? "Your answer" : waiting, maxlength: "4000" })
          .disabled(!canSay).value(m.text).on("input", ({ value }) => ChatRunMessage.UpdatedText({ text: value })),
        h.button.class("primary").attr("type", "submit").disabled(!canSay || m.text.trim() === "" || busy)
          .children("Send"),
        reply !== undefined && h.button.attr("type", "button").disabled(busy).on("click", ChatRunMessage.ClickedEnd())
          .children("End chat")
      )
      : h.a.class("button", "primary").attr("href", AppRoute.Chat.href()).children("Start new chat")
  )
}

// ---- The page ----

const ChatPageMessage = UiSchema.TaggedEnum({ RestoredLayout: {} })

/** Chat: the jobs this person may talk to, or one chat beside its run. */
export const ChatPage = Html.component({
  name: "ChatPage",
  props: Schema.Struct({
    user: UserSchema,
    job: Schema.NullOr(Schema.String),
    run: Schema.NullOr(Schema.String),
    /** The menu is not as it first was, so there is a layout to restore. */
    menuChanged: Schema.Boolean
  }),
  model: Schema.Null,
  message: ChatPageMessage,
  events: ChatEvents
}).make({
  init: () => null,
  update: { RestoredLayout: ($) => $.emit(ChatEvents.RestoredLayout()) },
  view: (h) => {
    const { job, menuChanged, run, user } = h.props
    return run === null
      ? ChatStart(h, { key: "start", props: { user, job } })
      : ChatRun(h, {
        key: `run:${run}`,
        props: { id: run, menuChanged },
        onEmit: { RestoredLayout: () => ChatPageMessage.RestoredLayout() }
      })
  }
})
