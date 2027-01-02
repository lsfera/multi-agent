import type { ModelCall, RunDetail, RunEvent } from "@agent-platform/contracts"
import { readRunId, RunDetailSchema } from "@agent-platform/contracts"
import { Clock, Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlFiles } from "effect/ui/html"
import { KillRun } from "../api/commands"
import { ApprovalCard, timeToAnswer } from "../pages/ApprovalCard"
import { isVersion, short } from "../short"
import { aria, Badge, ConfirmButton, isTab, Json, RunLink } from "../ui"
import { amountText, fieldText, statusText, valueText } from "../words"
import { KeepTestForm } from "./KeepTestForm"
import {
  duration,
  endOf,
  entriesOf,
  type Entry,
  type Group,
  inputOf,
  isActive,
  outputOf,
  skillsRead,
  type SpanKind,
  spansOf,
  ticks,
  totals
} from "./model"
import { TeamRuns } from "./TeamRuns"

/** Saves the record as a file, for whoever has to keep or check it. */
const DownloadRecord = Command.make(
  "console/DownloadRecord",
  { args: { detail: RunDetailSchema } },
  ({ detail }) =>
    HtmlFiles.download(
      new File([JSON.stringify(detail, null, 2)], `${detail.run.id}.json`, { type: "application/json" })
    ).pipe(Effect.as(Component.noop))
)

const HistoryRow = Html.ref("HistoryRow", "li")

const FilterSchema = Schema.Literals(["all", "model", "tools", "governance", "conversation", "audit"])
type Filter = typeof FilterSchema.Type
const FILTERS: ReadonlyArray<{ readonly id: Filter; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "model", label: "Model" },
  { id: "tools", label: "Tools" },
  { id: "governance", label: "Policy and approvals" },
  { id: "conversation", label: "Conversation" },
  { id: "audit", label: "Audit log" }
]

const LEGEND: ReadonlyArray<{ readonly kind: SpanKind; readonly label: string }> = [
  { kind: "model", label: "Model" },
  { kind: "tool", label: "Tool" },
  { kind: "waiting", label: "Waiting for a person" }
]

export const RunRecordMessage = UiSchema.TaggedEnum({
  ClickedPause: {},
  ClickedDownload: {},
  ConfirmedKill: {},
  SucceededKillRun: {},
  FailedKillRun: { reason: Schema.String },
  Ticked: { now: Schema.Number },
  ClickedSpan: { eventId: Schema.String },
  HoveredSpan: { index: Schema.Number },
  LeftSpan: {},
  ChoseFilter: { filter: FilterSchema },
  ClickedOrder: {},
  ClickedExpandAll: {},
  ClickedJson: {},
  ClickedEntry: { id: Schema.String },
  ScrolledToEntry: {},
  DecidedApproval: {}
})

const RunRecordModel = Schema.Struct({
  /** The record as it was when updates were paused; `null` while it follows the run. */
  paused: Schema.NullOr(RunDetailSchema),
  notice: Schema.NullOr(Schema.String),
  /** The history entries that are open, the last one opened last. */
  open: Schema.Array(Schema.String),
  filter: FilterSchema,
  newest: Schema.Boolean,
  json: Schema.Boolean,
  /** The timeline row under the pointer or the focus. */
  over: Schema.NullOr(Schema.Number),
  now: Schema.Number
})
type RunRecordModel = typeof RunRecordModel.Type

const RunRecordDef = Html.component({
  name: "RunRecord",
  props: Schema.Struct({ detail: RunDetailSchema }),
  model: RunRecordModel,
  message: RunRecordMessage
})

type H = Html.H<typeof RunRecordMessage.Type>

const Stat = (h: H, label: string, value: string) =>
  h.div.class("stat").children(h.span.class("muted").children(label), h.strong(value))

// ---- Timeline ----

/** One row per thing the run did, on one time axis. Every value is also in the history below it. */
const timeline = RunRecordDef.fragment((h, shown: RunDetail, now: number, over: number | null) => {
  const start = Date.parse(shown.run.startedAt)
  const end = endOf(shown, now)
  const spans = spansOf(shown, now)
  if (shown.run.status === "queued") {
    return h.p.class("muted").children(
      "This run waits for its turn: its job, or your organization, has as many runs at work as it may. It starts by "
        + "itself when one of them ends or waits for a person."
    )
  }
  if (spans.length === 0) {
    return h.p.class("muted").children(
      "Nothing has happened yet. A run starts once a worker that serves its agent takes it up; if this stays empty, "
        + "that worker is not running."
    )
  }
  // A record written by another machine may start a little before the run says it did.
  const from = Math.min(start, ...spans.map((s) => s.start))
  const total = Math.max(1, end - from, ...spans.map((s) => s.end - from))
  const pct = (ms: number) => `${(100 * ms) / total}%`
  const marks = ticks(total)
  // Left as a whole too: a row that changes while the run goes on is another element, which nobody leaves.
  return h.div.class("timeline-chart").on("pointerleave", RunRecordMessage.LeftSpan()).children(
    h.div.class("legend").children(
      LEGEND.map((l) => h.span.key(l.kind).children(h.i.class("swatch", `span-${l.kind}`), l.label))
    ),
    h.div.class("tl-row", "tl-axis").attr("aria-hidden", "true").children(
      h.span,
      h.span.class("tl-track").children(
        marks.map((t) => h.span.key(String(t)).class("tl-tick").style({ left: pct(t) }).children(duration(t)))
      )
    ),
    spans.map((s, i) => {
      const length = s.end - s.start
      const after = s.end - from
      // Near the right edge the words go before the mark.
      const flip = after / total > 0.82
      return h.button.key(`${s.eventId}-${i}`)
        .attr("type", "button")
        .class("tl-row")
        .on("click", RunRecordMessage.ClickedSpan({ eventId: s.eventId }))
        .on("pointerenter", RunRecordMessage.HoveredSpan({ index: i }))
        .on("pointerleave", RunRecordMessage.LeftSpan())
        // Not at any focus: the browser gives it again when the window is come back to, and no pointer would leave then.
        .on("keyup", (e) => isTab(e) ? RunRecordMessage.HoveredSpan({ index: i }) : undefined)
        .on("blur", RunRecordMessage.LeftSpan())
        .on("keydown", ({ key }) => key === "Escape" && over === i ? RunRecordMessage.LeftSpan() : undefined)
        .children(
          h.span.class("tl-label").children(
            s.failed === true && h.b.class("tl-failed").attr("aria-label", "failed").children("✕"),
            s.label
          ),
          h.span.class("tl-track").children(
            marks.map((t) => h.i.key(String(t)).class("tl-grid").style({ left: pct(t) })),
            s.kind === "mark"
              ? h.i.class("tl-dot", s.failed === true && "tl-dot-failed").style({ left: pct(s.start - from) })
              : h.i.class("tl-bar", `span-${s.kind}`, s.open === true && "tl-open")
                .style({ left: pct(s.start - from), width: pct(length) }),
            s.kind !== "mark" && h.span.class("tl-time")
              .style(flip ? { right: pct(total - (s.start - from)) } : { left: pct(after) })
              .children(`${duration(length)}${s.open === true ? "…" : ""}`),
            over === i && h.span.class("tl-tip").attr("role", "tooltip")
              .style({ left: pct(Math.min(s.start - from, total * 0.6)) })
              .children(
                h.strong(s.kind === "mark" ? `at ${duration(s.start - from)}` : duration(length)),
                h.span(`${s.label}${s.failed === true ? " (failed)" : ""}${s.open === true ? " (still going)" : ""}`),
                s.kind !== "mark" && h.span(`from ${duration(s.start - from)} to ${duration(after)}`)
              )
          )
        )
    })
  )
})

// ---- Event history ----

/** One request to a model and what it answered, in full. */
const call = (h: H, c: ModelCall, key: string) =>
  h.div.key(key).class("call").children(
    h.dl(
      h.div(h.dt("Model"), h.dd(`${c.provider ? `${c.provider} · ` : ""}${c.model}`)),
      h.div(h.dt("Ran in"), h.dd(`${c.ranIn === "box" ? "the box" : "the worker"}, ${duration(c.durationMs)}`)),
      c.response !== undefined && h.div(
        h.dt("Tokens"),
        h.dd(
          `${c.response.usage.inputTokens} in, ${c.response.usage.outputTokens} out · stopped: ${c.response.stop}`
        )
      )
    ),
    h.details(h.summary("System prompt"), h.pre.class("prompt").children(c.system)),
    h.details(h.summary("Prompt"), h.pre.class("prompt").children(c.user)),
    h.details(
      h.summary(`Tools offered: ${c.tools.map((t) => t.name).join(", ") || "none"}`),
      Json(h, c.tools)
    ),
    h.h4("Answer"),
    c.response === undefined && h.p.class("error").children("The call gave no answer."),
    c.response?.text !== undefined && c.response.text !== "" && h.p.class("wrap").children(c.response.text),
    c.response?.call !== undefined && h.p("Called ", h.code(c.response.call.name)),
    c.response?.call !== undefined && Json(h, c.response.call.input)
  )

const eventContent = (h: H, e: RunEvent) => {
  const retry = e.attempt > 1 && h.p.class("muted").children(`Attempt ${e.attempt}`)
  switch (e.kind) {
    case "input":
      return [retry, h.p.class("muted").children(`Agent ${e.agentId}, requested by ${e.requester}`), Json(h, e.input)]
    case "model":
      return [
        retry,
        e.calls.length === 0 && h.p.class("muted").children("No model was called for this step."),
        ...e.calls.map((c, i) => call(h, c, String(i))),
        ...("proposal" in e ? [h.h4("Read as"), Json(h, e.proposal)] : [h.p.class("error").children(e.problem)])
      ]
    case "policy":
      return [
        retry,
        h.p("decision" in e ? `Decision: ${e.decision.replace("_", " ")}` : `No decision: ${e.problem}`),
        Json(h, e.args)
      ]
    case "approval":
      return [retry, h.p.class("muted").children(`Request ${e.approvalId}, amount ${e.amount}`), Json(h, e.args)]
    case "tool_call":
      return [
        retry,
        h.p.class("muted").children(
          `${e.replayed === true ? "A test: answered from the recording, nothing was called · " : ""}${
            e.sideEffect === "write" ? "Changes something" : "Reads only"
          }${e.approved === true ? ", approved" : ""} · idempotency key `,
          h.code(e.idempotencyKey)
        ),
        Json(h, e.args)
      ]
    case "tool_result":
      return [
        retry,
        h.p.class("muted").children(`Took ${duration(e.durationMs)}`),
        e.ok ? Json(h, e.result) : h.p.class("error").children(e.problem)
      ]
    case "not_recorded":
      return [
        retry,
        h.p.class("error").children(
          `A test answers from what was recorded when it was kept, and this was not: ${
            e.what === "reply"
              ? "the person said nothing more"
              : `${e.what === "approval" ? "the approval of " : ""}${e.tool ?? ""}`
          }.`
        ),
        Json(h, e.args)
      ]
    case "delegation":
      return [
        retry,
        ...e.tasks.flatMap((
          t
        ) => [
          t.peer
            ? h.p.class("muted").children(`${t.agent}, a remote agent on another platform`)
            : h.p.class("muted").children(`${t.agent}, run `, h.code(t.runId)),
          h.p.class("wrap").children(t.task)
        ])
      ]
    case "peer":
      return [
        retry,
        h.p.class("muted").children(`${e.peer}, task `, h.code(e.taskId)),
        ...(e.output ? [Json(h, e.output)] : [])
      ]
    case "would_write":
      return [
        retry,
        h.p.class("muted").children(
          "A trial changes nothing: this is the call it would have made, with what it would have sent."
        ),
        Json(h, e.args)
      ]
    case "message":
      return [h.p.class("wrap").children(e.text)]
  }
}

const entryContent = (h: H, entry: Entry) =>
  h.div.class("history-body").children(entry.audit !== undefined ? Json(h, entry.audit) : eventContent(h, entry.event))

/** The record of a run, one entry a line, opened for what it holds. */
const history = RunRecordDef.fragment((h, shown: RunDetail, model: RunRecordModel) => {
  const all = entriesOf(shown).filter((e) => model.filter === "all" || e.group === (model.filter as Group))
  const entries = model.newest ? [...all].reverse() : all
  const everything = entries.length > 0 && entries.every((e) => model.open.includes(e.id))
  return h.div(
    h.div.class("row", "wrapping").children(
      FILTERS.map((f) =>
        h.button.key(f.id).class("tab", f.id === model.filter && "active")
          .on("click", RunRecordMessage.ChoseFilter({ filter: f.id })).children(f.label)
      ),
      h.span.class("grow"),
      h.button.on("click", RunRecordMessage.ClickedOrder()).children(model.newest ? "Newest first" : "Oldest first"),
      h.button.on("click", RunRecordMessage.ClickedExpandAll()).children(everything ? "Collapse all" : "Expand all"),
      h.button.class("tab", model.json && "active").attr("aria-pressed", aria(model.json))
        .on("click", RunRecordMessage.ClickedJson()).children("JSON")
    ),
    model.json
      ? Json(h, entries.map((e) => e.event ?? e.audit))
      : h.ol.class("history").children(entries.map((e) => {
        const open = model.open.includes(e.id)
        return h.li.key(e.id).ref(HistoryRow.at(e.id)).children(
          h.button.attr("type", "button").class("history-line").attr("aria-expanded", aria(open))
            .on("click", RunRecordMessage.ClickedEntry({ id: e.id }))
            .children(
              h.span.class("muted").children(new Date(e.ts).toLocaleTimeString()),
              h.span.class("chip", `chip-${e.group}`).children(e.group),
              h.span.class("grow").children(
                e.failed === true && h.b.class("tl-failed").attr("aria-label", "failed").children("✕"),
                e.title
              ),
              h.span.class("muted").children(open ? "▾" : "▸")
            ),
          open && entryContent(h, e)
        )
      })),
    entries.length === 0 && h.p.class("muted").children("Nothing of this kind.")
  )
})

/** Every entry of the record that the list shows now. */
const shownEntries = (detail: RunDetail, filter: Filter) =>
  entriesOf(detail).filter((e) => filter === "all" || e.group === filter)

// ---- The page ----

/**
 * One run: what it was given and answered, what happened when, and everything that was recorded. The record comes
 * from the parent, which reads it; this shows it, and can hold it still while someone reads.
 */
export const RunRecord = RunRecordDef.make({
  init: () => ({
    paused: null,
    notice: null,
    open: [],
    filter: "all" as const,
    newest: false,
    json: false,
    over: null,
    now: 0
  }),
  update: {
    ClickedPause: ($) => $.evolve({ paused: $.model.paused === null ? $.props.detail : null }),
    ClickedDownload: ($) => $.run(DownloadRecord.make({ detail: $.model.paused ?? $.props.detail })),
    ConfirmedKill: ($) =>
      $.evolve({ notice: null }).run(
        KillRun.make({ runId: $.props.detail.run.id }).pipe(Command.match({
          onSuccess: () => RunRecordMessage.SucceededKillRun(),
          onFailure: (e) => RunRecordMessage.FailedKillRun({ reason: e.message })
        }))
      ),
    SucceededKillRun: ($) => $.evolve({ notice: "Kill requested." }),
    FailedKillRun: ($, { reason }) => $.evolve({ notice: reason }),
    Ticked: ($, { now }) => $.evolve({ now }),
    // Opening from the timeline brings the entry into view.
    ClickedSpan: ($, { eventId }) =>
      $.evolve({ open: (open) => [...open.filter((x) => x !== eventId), eventId], json: false, filter: "all" })
        .run(HtmlCommand.scrollIntoView(
          HistoryRow.at(eventId),
          () => RunRecordMessage.ScrolledToEntry(),
          { block: "nearest", behavior: "smooth" }
        )),
    HoveredSpan: ($, { index }) => $.evolve({ over: index }),
    LeftSpan: ($) => $.evolve({ over: null }),
    ChoseFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedOrder: ($) => $.evolve({ newest: (n) => !n }),
    ClickedExpandAll: ($) => {
      const entries = shownEntries($.model.paused ?? $.props.detail, $.model.filter)
      const everything = entries.length > 0 && entries.every((e) => $.model.open.includes(e.id))
      return $.evolve({ open: everything ? [] : entries.map((e) => e.id) })
    },
    ClickedJson: ($) => $.evolve({ json: (j) => !j }),
    ClickedEntry: ($, { id }) =>
      $.evolve({ open: (open) => open.includes(id) ? open.filter((x) => x !== id) : [...open, id] }),
    ScrolledToEntry: ($) => $.model,
    DecidedApproval: ($) => $.model
  },
  // While the run is under way its clock runs, so the time it has taken is seen to grow.
  subscriptions: ({ model, props }) => [
    isActive((model.paused ?? props.detail).run) && Subscription.make(
      "clock",
      Stream.tick("1 second").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => RunRecordMessage.Ticked({ now }))
      )
    )
  ],
  view: (h, model) => {
    const shown = model.paused ?? h.props.detail
    const { run } = shown
    const start = Date.parse(run.startedAt)
    const end = endOf(shown, Math.max(model.now, start))
    const { job } = readRunId(run.id)
    // Which versions it is held to: signs to compare with those on the job's page, not names.
    const versions = Object.entries(run.summary).filter(([, v]) => isVersion(v))
      .map(([k, v]) => `${k === "spec" ? "agent" : k.replace(/^integration\./, "API ")} ${short(String(v))}`)
    const sum = totals(shown)
    const output = outputOf(shown)
    const waiting = shown.approvals.filter((a) => a.status === "pending" && a.canDecide !== true)
    return h.div(
      h.div.class("row", "wrapping").children(
        h.h2.class("grow", "run-title").children(
          `${run.id} `,
          Badge(h, run.status),
          run.trial === true && [" ", Badge(h, run.summary.test === undefined ? "trial" : "test")]
        ),
        h.button.attr("aria-pressed", aria(model.paused !== null)).on("click", RunRecordMessage.ClickedPause())
          .children(model.paused !== null ? "Resume updates" : "Pause updates"),
        h.button.on("click", RunRecordMessage.ClickedDownload()).children("Download JSON"),
        shown.canKill === true && isActive(run) && ConfirmButton(h, {
          key: "kill",
          props: { label: "Kill run", confirm: "Click again to kill this run", busy: h.isRunning(KillRun) },
          onEmit: { Confirmed: () => RunRecordMessage.ConfirmedKill() }
        })
      ),
      model.notice !== null && h.p.class("muted").attr("role", "status").children(model.notice),
      model.paused !== null &&
        h.p.class("notice").children("Updates are paused: what you see is the run as it was when you paused."),
      waiting.map((a) =>
        h.p.key(a.id).class("notice").children(
          "Waiting for an approver to decide ",
          h.strong(a.tool ?? "an action"),
          `${a.amount !== 0 ? ` (amount ${amountText(a.amount)})` : ""}, asked for by ${a.requester}. `,
          "An approver decides it under Approvals. ",
          ...timeToAnswer(h, a)
        )
      ),
      shown.approvals.filter((a) => a.status === "pending" && a.canDecide === true).map((approval) =>
        ApprovalCard(h, {
          key: approval.id,
          props: { approval, onRun: true },
          onEmit: { Decided: () => RunRecordMessage.DecidedApproval() }
        })
      ),
      run.trial === true && h.p.class("muted").children(
        run.summary.test !== undefined
          ? "A test: the model is live, and tools are answered from what was recorded when the test was kept."
          : "A trial: it reads for real and stops before anything that would change something, which it records instead."
      ),
      h.div.class("stats").children(
        Stat(h, "Duration", duration(end - start)),
        Stat(h, "Model calls", String(sum.modelCalls)),
        Stat(h, "Tokens in / out", `${sum.inputTokens} / ${sum.outputTokens}`),
        Stat(h, "Tool calls", String(sum.toolCalls))
      ),
      h.div.class("card").children(
        h.dl(
          job !== undefined && h.div(h.dt("Job"), h.dd(job)),
          h.div(h.dt("Agent"), h.dd(run.agentId)),
          skillsRead(shown).length > 0 && h.div(h.dt("Skills read"), h.dd(skillsRead(shown).join(", "))),
          run.parent !== undefined && h.div(h.dt("Part of"), h.dd(RunLink(h, run.parent))),
          h.div(h.dt("Requested by"), h.dd(run.requester)),
          h.div(h.dt("Outcome"), h.dd(run.outcome === undefined ? "not yet" : statusText(run.outcome))),
          h.div(h.dt("Started"), h.dd(new Date(start).toLocaleString())),
          h.div(h.dt("Ended"), h.dd(isActive(run) ? "still going" : new Date(end).toLocaleString())),
          h.div(
            h.dt("Trace"),
            h.dd(
              shown.trace.url !== undefined
                ? h.a.attrs({ href: shown.trace.url, target: "_blank", rel: "noreferrer noopener" })
                  .children(shown.trace.id)
                : h.code(shown.trace.id)
            )
          ),
          Object.entries(run.summary).filter(([k, v]) => k !== "outcome" && !isVersion(v)).map(([k, v]) =>
            h.div.key(k).children(h.dt(fieldText(k)), h.dd(valueText(k, v)))
          ),
          versions.length > 0 && h.div(h.dt("Versions"), h.dd.class("muted").children(versions.join(" · ")))
        )
      ),
      h.div.class("boxes").children(
        h.div(h.h3("Input"), Json(h, inputOf(shown) ?? null)),
        h.div(
          h.h3("Result"),
          output !== undefined
            ? Json(h, output)
            : h.p.class("muted").children(isActive(run) ? "Not finished yet." : "It finished without an answer.")
        )
      ),
      shown.canKeepTest === true && !isActive(run) && KeepTestForm(h, { key: run.id, props: { detail: shown } }),
      TeamRuns(h, {
        key: `team:${run.id}`,
        props: {
          events: shown.events,
          ended: run.status === "succeeded" || run.status === "failed" || run.status === "cancelled",
          trial: run.trial === true
        }
      }),
      h.h3("Timeline"),
      timeline(h, shown, Math.max(model.now, start), model.over),
      h.h3("Event history"),
      history(h, shown, model)
    )
  }
})
