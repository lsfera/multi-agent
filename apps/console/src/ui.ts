import { type ListedRun, readRunId } from "@agent-platform/contracts"
import { Clock, Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { type Paged } from "./list"
import { AppRoute, runHref } from "./routes"
import { ago, exact, within } from "./time"
import { aboutRun, count, runName, statusText } from "./words"

// Pieces every page uses: plain view functions for what holds no state, components for what does.

/** A boolean as an ARIA state. */
export const aria = (on: boolean): "true" | "false" => on ? "true" : "false"

/** The Tab key alone, as it is let go: what has the focus was come to with it. */
export const isTab = (e: Html.KeyPayload): boolean => e.key === "Tab" && !e.ctrl && !e.alt && !e.meta

/** A link to a run's page. Without words of its own it shows the id, shortened; the whole of it is on the page, and on hover. */
export const RunLink = <M>(h: Html.H<M>, id: string, text?: string) =>
  h.a.attrs({ href: runHref(id), title: id }).children(text ?? readRunId(id).short)

/** Shown until the first answer arrives, so an empty page is never mistaken for "nothing there". */
export const Loading = <M>(h: Html.H<M>) => h.p.class("muted").attr("role", "status").children("Loading…")

/** A failure to read or change something, in words, said to a screen reader as it appears. */
export const Problem = <M>(h: Html.H<M>, message: string) => h.p.class("error").attr("role", "alert").children(message)

/** Why a read failed, in words: the API's own message when it gave one. */
export const failureText = <A>(result: AsyncResult.Failure<A, { readonly message: string }>) =>
  Option.match(AsyncResult.error(result), {
    onNone: () => "Something went wrong. Reload the page to try again.",
    onSome: (e) => e.message
  })

/**
 * The top of every page: its name as the one heading the page opens with, and under it, in a sentence or two, what the
 * page is for. Pages do not make their own headings, so every page starts the same way.
 */
export const PageHeader = <M>(h: Html.H<M>, title: string, description?: string) =>
  h.div.class("page-header").children(
    h.h1(title),
    description === undefined ? null : h.p.class("lead").children(description)
  )

/** What a list says when it has nothing in it: one plain sentence, and where to go next, never a blank space. */
export const EmptyState = <M>(h: Html.H<M>, title: string, hint?: string) =>
  h.div.class("empty").children(
    h.p.class("empty-title").children(title),
    hint === undefined ? null : h.p.class("muted").children(hint)
  )

/**
 * A part of a card that opens and closes: its name and, beside it, a line that says what is inside, so the closed
 * card still tells enough to know whether to open it. The browser keeps it open or shut across redraws. `open`: how it
 * starts.
 */
export const Accordion = <M, R = never>(
  h: Html.H<M>,
  options: { readonly title: string; readonly hint?: string; readonly open?: boolean },
  ...body: View.Children<M, R>
) =>
  h.details.key(options.title).class("accordion").attr("open", options.open === true ? "" : undefined).children(
    h.summary.children(
      h.span.class("accordion-title").children(options.title),
      options.hint === undefined ? null : h.span.class("muted", "accordion-hint").children(options.hint)
    ),
    h.div.class("accordion-body").children(...body)
  )

/** A box to search a list in. What is typed comes back as a message on every keystroke. */
export const SearchBox = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string
    readonly placeholder: string
    readonly value: string
    readonly onInput: (value: string) => M
  }
) =>
  h.input
    .attrs({ type: "search", "aria-label": options.label, placeholder: options.placeholder })
    .value(options.value)
    .on("input", ({ value }) => options.onInput(value))

/**
 * Where a person is in a long list, and the way to the pages on either side. A list of one page shows only its count,
 * since there is nowhere to go.
 */
export const Pager = <M>(
  h: Html.H<M>,
  options: {
    readonly noun: string
    /** The noun for one of them. */
    readonly one: string
    readonly paged: Paged<unknown>
    readonly previous: M
    readonly next: M
  }
) => {
  const { paged } = options
  const where = paged.total === 0
    ? `No ${options.noun}`
    : paged.pageCount === 1
    ? count(paged.total, options.one, options.noun)
    : `${paged.from}–${paged.to} of ${paged.total} ${options.noun}`
  return h.div.class("pager").attrs({ role: "group", "aria-label": `Pages of ${options.noun}` }).children(
    h.span.class("muted").attr("role", "status").children(where),
    paged.pageCount > 1 && h.div.key("buttons").class("row").children(
      h.button.attr("type", "button").disabled(paged.page === 0).on("click", options.previous).children("Previous"),
      h.span.class("muted").children(`Page ${paged.page + 1} of ${paged.pageCount}`),
      h.button.attr("type", "button").disabled(paged.page >= paged.pageCount - 1).on("click", options.next)
        .children("Next")
    )
  )
}

/** The marks for what a role may do with a job. They take the colour of the text around them; the word beside each says the same. */
export const Icon = <M>(h: Html.H<M>, name: "view" | "edit" | "run") => {
  const svg = h.svg.class("icon").attrs({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true"
  })
  return name === "view"
    ? svg.children(
      h.path.attr("d", "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"),
      h.circle.attrs({ cx: "12", cy: "12", r: "3" })
    )
    : name === "edit"
    ? svg.children(h.path.attr("d", "M12 20h9"), h.path.attr("d", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"))
    : svg.children(h.path.attr("d", "M6 4l14 8-14 8z"))
}

/** A status as a small coloured word. */
export const Badge = <M>(h: Html.H<M>, text: string) =>
  h.span.class("badge", `badge-${text}`).children(statusText(text))

/**
 * A cell of a table that turns into one block a row on a narrow screen (`table.stack`): there the column's name stands
 * before the value, since the heading row is out of sight.
 */
export const Cell = <M>(h: Html.H<M>, column: string) => h.td.key(column).attr("data-column", column)

/** Which run a row of a table is: what it is called, a link to its page, and under it what it was started with. */
export const RunCell = <M>(
  h: Html.H<M>,
  run: ListedRun,
  jobs: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  member = false
) => {
  const { mark, name } = runName(run, jobs)
  const about = aboutRun(run)
  return Cell(h, "Run").class("run-cell").children(
    h.div(
      member && h.span.class("muted").attr("aria-label", "member of the run above").children("↳ "),
      // In a table whose rows open (`table.clickable`) it covers its row.
      h.a.class("row-link").attrs({ href: runHref(run.id), title: run.id }).children(
        name,
        mark !== undefined && h.span.class("mark").children(` ${mark}`)
      ),
      run.trial === true && [" ", Badge(h, run.summary.test === undefined ? "trial" : "test")]
    ),
    about !== "" && h.div.class("muted", "run-about").children(about)
  )
}

/** That a definition came with a pack, which is why it has no way to change it here. */
export const PartOfPack = <M>(h: Html.H<M>, pack: { readonly title: string; readonly origin: "git" | "file" }) =>
  h.p.class("muted").children(
    "Part of the pack ",
    h.a.attr("href", AppRoute.Packs.href()).children(pack.title),
    pack.origin === "file" ? ", which came from a file and was not reviewed in git" : "",
    ". It is changed through the pack; detach the pack to change it by hand."
  )

/** A value as indented JSON. */
export const Json = <M>(h: Html.H<M>, value: unknown) =>
  h.pre.class("json").children(JSON.stringify(value, null, 2) ?? "undefined")

/** What a form still needs before it can be saved, next to its disabled button: a greyed button alone says nothing. */
export const Missing = <M>(h: Html.H<M>, items: ReadonlyArray<string | false | undefined>) => {
  const left = items.filter((x): x is string => typeof x === "string")
  return left.length === 0 ? null : h.span.class("muted").children(`Still needed: ${left.join(", ")}.`)
}

// ---- The time now, shared ----

const NowMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.Number } })

/**
 * The time now, read every 30 seconds and shared with whatever shows how long ago something was. Hosted on the root,
 * so one clock serves every page. Zero until the first reading, a moment after the console starts.
 */
export const Now = Component.define({
  name: "Now",
  model: Schema.Number,
  message: NowMessage,
  shares: ({ model }) => model
}).make({
  init: () => 0,
  update: { Ticked: (_, { now }) => now },
  subscriptions: () => [
    Subscription.make(
      "clock",
      Stream.tick("30 seconds").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => NowMessage.Ticked({ now }))
      )
    )
  ]
})

/** A moment as "3 min ago", with the exact time on hover. */
export const When = Html.component({
  name: "When",
  props: Schema.Struct({ iso: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { now: Now }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.time.attrs({ datetime: h.props.iso, title: exact(h.props.iso) }).children(
      h.reads.now === 0 ? exact(h.props.iso) : ago(h.props.iso, h.reads.now)
    )
})

/**
 * `When` with a key of its own. `of`: whose moment it is, as two things of a page may have the same one (runs that were
 * started together), and a page with one key twice is not drawn at all by the development server.
 */
export const when = <M>(h: Html.H<M>, iso: string, of: string) => When(h, { key: `${of} ${iso}`, props: { iso } })

/** The time there is until a moment, as "in the next 40 min", with the exact time on hover. */
export const Within = Html.component({
  name: "Within",
  props: Schema.Struct({ iso: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { now: Now }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.time.attrs({ datetime: h.props.iso, title: exact(h.props.iso) }).children(
      h.reads.now === 0 ? `by ${exact(h.props.iso)}` : within(h.props.iso, h.reads.now)
    )
})

// ---- A button for what cannot be undone ----

const ConfirmButtonMessage = UiSchema.TaggedEnum({
  ClickedButton: {},
  LeftButton: {},
  WaitedTooLong: {}
})
const ConfirmButtonEvents = UiSchema.TaggedEnum({ Confirmed: {} })

/** How long the button stays armed after its first click. */
const ARMED = "5 seconds"

/**
 * A button for something that cannot be undone: the first click arms it, the second does it. It disarms by itself
 * after a few seconds or when focus leaves it, so a forgotten first click never turns a later click into a deletion.
 * `busy`: the change is being made, so it cannot be asked again.
 */
export const ConfirmButton = Html.component({
  name: "ConfirmButton",
  props: Schema.Struct({ label: Schema.String, confirm: Schema.String, busy: Schema.Boolean }),
  model: Schema.Struct({ armed: Schema.Boolean, armings: Schema.Number }),
  message: ConfirmButtonMessage,
  events: ConfirmButtonEvents
}).make({
  init: () => ({ armed: false, armings: 0 }),
  update: {
    ClickedButton: ($) =>
      $.model.armed
        ? $.evolve({ armed: false }).emit(ConfirmButtonEvents.Confirmed())
        : $.evolve({ armed: true, armings: (n) => n + 1 }),
    LeftButton: ($) => $.evolve({ armed: false }),
    WaitedTooLong: ($) => $.evolve({ armed: false })
  },
  // Each arming has its own timer, so arming again starts the wait over.
  subscriptions: ({ model }) => [
    model.armed && Subscription.make(
      "disarm",
      model.armings,
      () => Stream.fromEffect(Effect.as(Effect.sleep(ARMED), ConfirmButtonMessage.WaitedTooLong()))
    )
  ],
  view: (h, model) =>
    h.button
      .attr("type", "button")
      .class(model.armed ? "danger" : "danger-quiet")
      .disabled(h.props.busy)
      .on("click", ConfirmButtonMessage.ClickedButton())
      .on("blur", ConfirmButtonMessage.LeftButton())
      .children(model.armed ? h.props.confirm : h.props.label)
})
