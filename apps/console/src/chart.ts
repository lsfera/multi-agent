import { Schema } from "effect"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { marksOf, named, shortNumber, tookText } from "./scale"
import { Accordion, isTab } from "./ui"

/**
 * Colours by what they say, not by their place: `good` and `bad` are kept for how something ended, `rest` for what is
 * not over. The values (styles.css) are checked for people who see colours differently, next to each other in this
 * order, on the console's light and dark cards.
 */
const ChartColorSchema = Schema.Literals(["good", "first", "second", "bad", "rest"])
export type ChartColor = typeof ChartColorSchema.Type
const SeriesSchema = Schema.Struct({
  name: Schema.String,
  color: ChartColorSchema,
  /** One for each slot; none where there is nothing to say, as the time of no run. */
  values: Schema.Array(Schema.NullOr(Schema.Number))
})
export type ChartSeries = typeof SeriesSchema.Type

const ChartMessage = UiSchema.TaggedEnum({
  Pointed: { at: Schema.Number },
  Focused: {},
  Moved: { by: Schema.Number },
  Left: {}
})

const KEYS: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }
const pct = (part: number) => `${100 * part}%`

/**
 * Numbers over time: stacked columns for what adds up, lines for what does not. Pointing at a slot, or going there with
 * the arrow keys, says all of its numbers; the table below has them all, for whoever does not see the chart.
 */
export const Chart = Html.component({
  name: "Chart",
  props: Schema.Struct({
    title: Schema.String,
    about: Schema.optional(Schema.String),
    form: Schema.Literals(["columns", "lines"]),
    /** What the numbers are: counts, or seconds. */
    of: Schema.Literals(["count", "time"]),
    /** What a slot is, for the table's first column: "Hour", "Day". */
    step: Schema.String,
    slots: Schema.Array(Schema.Struct({ axis: Schema.String, full: Schema.String })),
    series: Schema.Array(SeriesSchema)
  }),
  model: Schema.Struct({ at: Schema.NullOr(Schema.Number) }),
  message: ChartMessage
}).make({
  init: () => ({ at: null }),
  update: {
    Pointed: ($, { at }) => $.evolve({ at }),
    Focused: ($) => $.evolve({ at: (at) => at ?? $.props.slots.length - 1 }),
    Moved: ($, { by }) => {
      const last = $.props.slots.length - 1
      return $.evolve({ at: Math.min(last, Math.max(0, ($.model.at ?? last) + by)) })
    },
    Left: ($) => $.evolve({ at: null })
  },
  view: (h, model) => {
    const { about, form, of, series, slots, step, title } = h.props
    const places = slots.length
    const value = (s: ChartSeries, i: number) => s.values[i] ?? null
    const totalOf = (i: number) => series.reduce((sum, s) => sum + (value(s, i) ?? 0), 0)
    const say = of === "time" ? tookText : (n: number) => n.toLocaleString()
    const names = named(places)
    // A period of fewer slots than before leaves the pointer beyond the end.
    const at = model.at !== null && model.at < places ? model.at : null
    const middle = (i: number) => (i + 0.5) / places
    const added = form === "columns" && series.length > 1

    const slotsOf = (body: (i: number) => View.Children<typeof ChartMessage.Type, never>[number]) =>
      h.div.key("slots").class("chart-slots").children(
        slots.map((_, i) =>
          h.div.key(String(i)).class("chart-slot", at === i && "on")
            .on("pointerenter", ChartMessage.Pointed({ at: i }))
            // A finger leaves as it is lifted, and only then is this a click: what was tapped stays, until a tap elsewhere.
            .on("click", ChartMessage.Pointed({ at: i }))
            .children(body(i))
        )
      )
    const columns = (top: number) =>
      slotsOf((i) => {
        const shown = series.filter((s) => (value(s, i) ?? 0) > 0)
        return h.div.class("chart-column").children(shown.map((s, n) => {
          const below = shown.slice(0, n).reduce((sum, b) => sum + value(b, i)!, 0)
          return h.i.key(s.name).class("chart-part", `chart-${s.color}`, n === shown.length - 1 && "top")
            .style({ bottom: pct(below / top), height: pct(value(s, i)! / top) })
        }))
      })
    const line = (s: ChartSeries, top: number) => {
      // A slot with nothing to say breaks the line: nothing is drawn where nothing was measured.
      const d = slots.map((_, i) => {
        const v = value(s, i)
        return v === null
          ? ""
          : `${value(s, i - 1) === null ? "M" : "L"}${1000 * middle(i)} ${1000 * (1 - v / top)}`
      }).join("")
      return [
        h.svg.key("line").class("chart-lines")
          .attrs({ viewBox: "0 0 1000 1000", preserveAspectRatio: "none", "aria-hidden": "true" })
          .children(
            h.path.class("chart-line", `chart-${s.color}`).attrs({ d, "vector-effect": "non-scaling-stroke" })
          ),
        h.div.key("dots").children(slots.map((_, i) => {
          const v = value(s, i)
          const alone = value(s, i - 1) === null && value(s, i + 1) === null
          return v !== null && (alone || i === at) &&
            h.i.key(String(i)).class("chart-dot", `chart-${s.color}`)
              .style({ left: pct(middle(i)), top: pct(1 - v / top) })
        })),
        slotsOf(() => null)
      ]
    }

    const readout = () =>
      h.div.key("readout").class("chart-readout").attr("role", "status").children(
        at !== null && h.div.class("chart-tip")
          .style(middle(at) > 0.5 ? { right: pct(1 - middle(at)) } : { left: pct(middle(at)) })
          .children(
            h.span(slots[at]!.full),
            // The highest first, as they lie in a column.
            (form === "columns" ? [...series].reverse() : series).map((s) => {
              const v = value(s, at)
              return h.span.key(s.name).class("chart-tip-row").children(
                h.i.class("chart-key", "line", `chart-${s.color}`),
                h.strong(v === null ? "none" : say(v)),
                h.span(s.name)
              )
            }),
            added &&
              h.span.key("sum").class("chart-tip-row").children(h.i, h.strong(say(totalOf(at))), h.span("In all"))
          )
      )

    // Lines have a panel and an axis each, as one of them is often many times the other and would press it to the floor.
    const panel = (
      key: string,
      highest: number,
      draw: (top: number) => View.Children<typeof ChartMessage.Type, never>
    ) => {
      const marks = marksOf(highest, of, form === "columns" ? 4 : 2)
      const top = marks.at(-1)!
      const texts = marks.map((m) => of === "time" ? tookText(m) : shortNumber(m))
      return [
        form === "lines" && h.p.key(`name:${key}`).class("chart-name").children(key),
        h.div.key(`axis:${key}`).class("chart-y").attr("aria-hidden", "true").children(
          texts.map((text, i) => h.span.key(text).style({ bottom: pct(marks[i]! / top) }).children(text)),
          // Out of sight: it makes the axis as wide as its widest word.
          h.b.children(texts.reduce((a, b) => b.length > a.length ? b : a))
        ),
        h.div.key(`plot:${key}`).class("chart-plot").children(
          marks.map((m) => h.i.key(`grid${m}`).class("chart-grid").style({ bottom: pct(m / top) })),
          ...draw(top)
        )
      ]
    }
    const highestOf = (s: ChartSeries) => Math.max(0, ...s.values.map((v) => v ?? 0))

    return h.figure.class("card", "chart").children(
      h.figcaption.children(h.h3(title), about === undefined ? null : h.p.class("muted").children(about)),
      form === "columns" && series.length > 1 && h.div.key("legend").class("legend").children(
        series.map((s) => h.span.key(s.name).children(h.i.class("chart-key", `chart-${s.color}`), s.name))
      ),
      h.div.key("body").class("chart-body", form === "lines" && "chart-panels")
        .attrs({
          tabindex: "0",
          role: "group",
          "aria-label": `${title}: the arrow keys go through it, and the table below has all of its numbers`
        })
        .on("pointerleave", ChartMessage.Left())
        // Come to by the Tab key. Not at any focus: the browser gives it again when the window is come back to, and what
        // opened then would stay, as no pointer leaves it.
        .on("keyup", (e) => isTab(e) ? ChartMessage.Focused() : undefined)
        .on("blur", ChartMessage.Left())
        .on("keydown", (e) => {
          const by = KEYS[e.key]
          return by !== undefined
            ? ChartMessage.Moved({ by })
            : e.key === "Escape" && model.at !== null
            ? ChartMessage.Left()
            : undefined
        }, { preventDefault: true })
        .children(
          form === "columns"
            ? panel(title, Math.max(0, ...slots.map((_, i) => totalOf(i))), (top) => [columns(top), readout()])
            : series.flatMap((s, n) => panel(s.name, highestOf(s), (top) => [...line(s, top), n === 0 && readout()])),
          h.div.key("names").class("chart-x", places > 12 && "many").attr("aria-hidden", "true").children(
            slots.map((s, i) =>
              names[i] === true && h.span.key(String(i)).style({ left: pct(middle(i)) }).children(s.axis)
            )
          )
        ),
      Accordion(
        h,
        { title: "As a table" },
        h.div.class("chart-table").children(
          h.table.children(
            h.thead(h.tr(
              [step, ...series.map((s) => s.name), ...(added ? ["In all"] : [])].map((c) =>
                h.th.key(c).attr("scope", "col").children(c)
              )
            )),
            h.tbody(slots.map((s, i) =>
              h.tr.key(String(i)).children(
                h.th.attr("scope", "row").children(s.full),
                series.map((x) => h.td.key(x.name).children(value(x, i) === null ? "none" : say(value(x, i)!))),
                added && h.td.key("sum").children(say(totalOf(i)))
              )
            ))
          )
        )
      )
    )
  }
})
