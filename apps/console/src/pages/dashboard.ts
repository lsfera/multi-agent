import type { Dashboard, DashboardPeriod } from "@agent-platform/contracts"
import type { ChartColor, ChartSeries } from "../chart"
import { statusText } from "../words"

// What the dashboard's numbers are called and how they are put together. Nothing here draws.

export const PERIODS: ReadonlyArray<{ readonly id: DashboardPeriod; readonly label: string }> = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "90d", label: "90 days" },
  { id: "12m", label: "12 months" }
]

/** How a run ended, as a chart tells it: the many outcomes come down to whether somebody has to look. */
export type End = "succeeded" | "stopped" | "wrong" | "open"
const END: Readonly<Record<string, End>> = {
  succeeded: "succeeded",
  rejected: "stopped",
  approval_timeout: "stopped",
  input_timeout: "stopped",
  cancelled: "stopped",
  would_write: "stopped",
  open: "open"
}
/** An outcome that this console does not know counts as one to look at, never as a good one. */
export const endOf = (outcome: string): End => END[outcome] ?? "wrong"
type Ends = Dashboard["total"]["ends"]
export const endsOf = (ends: Ends): Readonly<Record<End, number>> => {
  const sum = { succeeded: 0, stopped: 0, wrong: 0, open: 0 }
  for (const [outcome, n] of Object.entries(ends)) sum[endOf(outcome)] += n
  return sum
}
export const runsOf = (ends: Ends): number => Object.values(ends).reduce((sum, n) => sum + n, 0)

/** The part of the runs that ended which succeeded, in percent. None have ended: nothing to say. */
export const successOf = (ends: Ends): number | undefined => {
  const by = endsOf(ends)
  const ended = by.succeeded + by.stopped + by.wrong
  // Never "100%" while one did not succeed, nor "0%" while one did.
  if (ended === 0) return undefined
  const part = (100 * by.succeeded) / ended
  return part > 99 && part < 100 ? 99 : part > 0 && part < 1 ? 1 : Math.round(part)
}

/** Every outcome by its own name, the most frequent first: "12 succeeded, 2 rejected, 3 not ended". */
export const outcomesText = (ends: Ends): string =>
  [
    ...Object.entries(ends).filter(([outcome, n]) => outcome !== "open" && n > 0)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([outcome, n]) => [n, statusText(outcome)] as const),
    ...(ends["open"] ? [[ends["open"], "not ended"] as const] : [])
  ].map(([n, how]) => `${n.toLocaleString()} ${how}`).join(", ")

const HALF_DAY = 43_200_000
/** What a slot is called: on the axis, and in full. The last one is not over. */
export const slotNames = (d: Pick<Dashboard, "step" | "slots">, locale?: string) =>
  d.slots.map(({ at }, i) => {
    const from = new Date(at)
    // The middle of a day or month is in it whatever the clock did at its start.
    const inside = new Date(from.getTime() + HALF_DAY)
    const text = (date: Date, options: Intl.DateTimeFormatOptions) => date.toLocaleString(locale, options)
    const [axis, full] = d.step === "hour"
      ? [
        text(from, { hour: "2-digit", minute: "2-digit" }),
        text(from, { weekday: "short", hour: "2-digit", minute: "2-digit" })
      ]
      : d.step === "day"
      ? [
        text(inside, { day: "numeric", month: "short" }),
        text(inside, { weekday: "short", day: "numeric", month: "short" })
      ]
      : [text(inside, { month: "short" }), text(inside, { month: "long", year: "numeric" })]
    return { axis, full: i === d.slots.length - 1 ? `${full}, so far` : full }
  })

const series = (name: string, color: ChartColor, values: ChartSeries["values"]): ChartSeries => ({
  name,
  color,
  values
})
/** A series that is nothing but zeros takes no place in the legend, unless none would be left. */
const present = (all: ReadonlyArray<ChartSeries>) => {
  const some = all.filter((s) => s.values.some((v) => v !== null && v > 0))
  return some.length === 0 ? all.slice(0, 1) : some
}

export const endSeries = (d: Dashboard): ReadonlyArray<ChartSeries> => {
  const by = d.slots.map((s) => endsOf(s.ends))
  return present([
    series("Succeeded", "good", by.map((e) => e.succeeded)),
    series("Stopped", "first", by.map((e) => e.stopped)),
    series("Went wrong", "bad", by.map((e) => e.wrong)),
    series("Not ended", "rest", by.map((e) => e.open))
  ])
}
export const timeSeries = (d: Dashboard): ReadonlyArray<ChartSeries> => [
  series("Half done within", "first", d.slots.map((s) => s.seconds?.median ?? null)),
  series("95 of 100 done within", "first", d.slots.map((s) => s.seconds?.p95 ?? null))
]
export const tokenSeries = (d: Dashboard): ReadonlyArray<ChartSeries> => [
  series("Tokens read", "first", d.slots.map((s) => s.inputTokens)),
  series("Tokens written", "second", d.slots.map((s) => s.outputTokens))
]
export const approvalSeries = (d: Dashboard): ReadonlyArray<ChartSeries> => {
  const by = d.slots.map((s) => s.approvals)
  return present([
    series("Approved", "good", by.map((a) => a.approved)),
    series("Rejected", "first", by.map((a) => a.rejected)),
    series("Nobody answered", "second", by.map((a) => a.expired)),
    series("Still waiting", "rest", by.map((a) => Math.max(0, a.asked - a.approved - a.rejected - a.expired)))
  ])
}
