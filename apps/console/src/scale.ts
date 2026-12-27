// Numbers and times of a chart, in words, and the round numbers of its axis.

/** A number and what it counts, never on two lines. */
const of = (n: number, unit: string) => `${n}\u00a0${unit}`

/** A time as a person says it: "4.2 s", "3 min 20 s", "2 h 5 min", "3 days 4 h". */
export const tookText = (seconds: number): string => {
  if (seconds < 0.95) return seconds === 0 ? of(0, "s") : `under ${of(1, "s")}`
  if (seconds < 9.95) return of(Number(seconds.toFixed(1)), "s")
  const s = Math.round(seconds)
  const two = (big: number, one: string, small: number, other: string) =>
    small === 0 ? of(big, one) : `${of(big, one)} ${of(small, other)}`
  if (s < 60) return of(s, "s")
  if (s < 3600) return two(Math.floor(s / 60), "min", s % 60, "s")
  const min = Math.round(seconds / 60)
  if (min < 1440) return two(Math.floor(min / 60), "h", min % 60, "min")
  const h = Math.round(seconds / 3600)
  return two(Math.floor(h / 24), h < 48 ? "day" : "days", h % 24, "h")
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 })
/** A number short enough for a tile or an axis: whole up to 9,999, then "12.9K". */
export const shortNumber = (n: number): string => n < 10_000 ? Math.round(n).toLocaleString() : compact.format(n)

const MIN = 60
const HOUR = 3600
const DAY = 86_400
const TIMES = [
  1,
  2,
  5,
  10,
  15,
  30,
  MIN,
  2 * MIN,
  5 * MIN,
  10 * MIN,
  15 * MIN,
  30 * MIN,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
  2 * DAY,
  5 * DAY,
  10 * DAY
]
const countStep = (max: number, most: number) => {
  const power = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, max / most))))
  return [1, 2, 5, 10].map((n) => n * power).find((n) => max / n <= most) ?? 10 * power
}
const timeStep = (max: number, most: number) => TIMES.find((n) => max / n <= most) ?? DAY * Math.ceil(max / most / DAY)

/** The marks of an axis from zero, at most `most` steps: all round numbers, the last one not under `max`. */
export const marksOf = (max: number, of: "count" | "time", most = 4): ReadonlyArray<number> => {
  const step = of === "time" ? timeStep(max, most) : countStep(max, most)
  return Array.from({ length: Math.max(1, Math.ceil(max / step)) + 1 }, (_, i) => i * step)
}

/** Which of so many places on an axis get their name: some five of them, evenly, the last always. More would touch on a phone. */
export const named = (places: number, most = 5): ReadonlyArray<boolean> => {
  const step = Math.max(1, Math.ceil(places / most))
  return Array.from({ length: places }, (_, i) => (places - 1 - i) % step === 0)
}
