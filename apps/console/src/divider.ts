import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// The line between two panels, which gives either more of the room.

const DividerMessage = UiSchema.TaggedEnum({
  Pressed: { at: Schema.Number },
  Dragged: { at: Schema.Number },
  Released: {},
  Chose: { value: Schema.Number },
  DoubleClicked: {}
})
const DividerEvents = UiSchema.TaggedEnum({
  /** Held at a point of the page, moved there, let go: the panel it sizes follows. */
  Taken: { at: Schema.Number },
  Moved: { at: Schema.Number },
  Dropped: {},
  /** A size chosen without dragging. Whoever hears it holds it to `min` and `max`. */
  Chosen: { value: Schema.Number },
  /** Back to the first size. */
  Restored: {}
})

/**
 * It is dragged, or moved with the arrow keys once it has the focus; a double click gives the first size again. `value`
 * is the size of the panel it is for, in whatever the page counts it: the one before it when they stand side by side, the
 * one below it when `stacked`.
 */
export const Divider = Html.component({
  name: "Divider",
  props: Schema.Struct({
    label: Schema.String,
    stacked: Schema.optional(Schema.Boolean),
    value: Schema.Number,
    min: Schema.Number,
    max: Schema.Number,
    /** How far one press of an arrow key moves it. */
    step: Schema.Number
  }),
  model: Schema.Struct({ held: Schema.Boolean }),
  message: DividerMessage,
  events: DividerEvents
}).make({
  init: () => ({ held: false }),
  update: {
    Pressed: ($, { at }) => $.evolve({ held: true }).emit(DividerEvents.Taken({ at })),
    Dragged: ($, { at }) => $.emit(DividerEvents.Moved({ at })),
    Released: ($) => $.evolve({ held: false }).emit(DividerEvents.Dropped()),
    Chose: ($, { value }) => $.emit(DividerEvents.Chosen({ value })),
    DoubleClicked: ($) => $.emit(DividerEvents.Restored())
  },
  view: (h, { held }) => {
    const { label, max, min, stacked = false, step, value } = h.props
    const [less, more] = stacked ? ["ArrowDown", "ArrowUp"] : ["ArrowLeft", "ArrowRight"]
    const keys: Readonly<Record<string, number>> = { [less]: value - step, [more]: value + step, Home: min, End: max }
    const at = (e: { readonly x: number; readonly y: number }) => stacked ? e.y : e.x
    return h.div.class("divider", stacked && "across", held && "held")
      .attrs({
        role: "separator",
        tabindex: "0",
        "aria-orientation": stacked ? "horizontal" : "vertical",
        "aria-label": label,
        "aria-valuemin": String(min),
        "aria-valuemax": String(max),
        "aria-valuenow": String(Math.round(value)),
        title: "Drag to resize, double click for the first size"
      })
      // Captured, so that it goes on wherever the pointer is until it is let go.
      .on("pointerdown", (e) => e.button === 0 ? DividerMessage.Pressed({ at: at(e) }) : undefined, {
        capturePointer: true
      })
      .on("pointermove", (e) => held ? DividerMessage.Dragged({ at: at(e) }) : undefined)
      .on("pointerup", () => held ? DividerMessage.Released() : undefined)
      .on("pointercancel", () => held ? DividerMessage.Released() : undefined)
      .on("dblclick", DividerMessage.DoubleClicked())
      .on("keydown", (e) => {
        const to = keys[e.key]
        return to === undefined ? undefined : DividerMessage.Chose({ value: to })
      }, { preventDefault: true })
  }
})
