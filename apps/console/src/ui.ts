import { Clock, Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { runHref } from "./routes"
import { ago, exact } from "./time"

// Pieces every page uses: plain view functions for what holds no state, components for what does.

/** A boolean as an ARIA state. */
export const aria = (on: boolean): "true" | "false" => on ? "true" : "false"

/** A link to a run's page. */
export const RunLink = <M>(h: Html.H<M>, id: string, text?: string) =>
  h.a.attr("href", runHref(id)).children(text ?? id)

/** Shown until the first answer arrives, so an empty page is never mistaken for "nothing there". */
export const Loading = <M>(h: Html.H<M>) => h.p.class("muted").attr("role", "status").children("Loading…")

/** A failure to read or change something, in words. */
export const Problem = <M>(h: Html.H<M>, message: string) => h.p.class("error").children(message)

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
    h.h2(title),
    description === undefined ? null : h.p.class("lead").children(description)
  )

/** What a list says when it has nothing in it: one plain sentence, and where to go next, never a blank space. */
export const EmptyState = <M>(h: Html.H<M>, title: string, hint?: string) =>
  h.div.class("empty").children(
    h.p.class("empty-title").children(title),
    hint === undefined ? null : h.p.class("muted").children(hint)
  )

/** A status as a small coloured word. */
export const Badge = <M>(h: Html.H<M>, text: string) =>
  h.span.class("badge", `badge-${text}`).children(text.replaceAll("_", " "))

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

/** `When` keyed by the moment, for a list. */
export const when = <M>(h: Html.H<M>, iso: string) => When(h, { key: iso, props: { iso } })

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
