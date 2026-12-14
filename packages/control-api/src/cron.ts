// Cron lines for job schedules, checked before they are saved. Temporal checks a line only when the schedule is made,
// and a line it refuses would leave that job without a schedule long after someone saved it. So this accepts a strict
// part of what Temporal accepts: five fields of numbers, `*`, ranges, lists and steps; no names, `?`, `L` or `@daily`.

interface Field {
  readonly name: string
  readonly min: number
  readonly max: number
}

const FIELDS: readonly Field[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of the week", min: 0, max: 6 }
]

const ITEM = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/

/** The values one field allows, or why it is not one Temporal would surely take. */
const valuesOf = (text: string, f: Field): ReadonlySet<number> | string => {
  const values = new Set<number>()
  for (const item of text.split(",")) {
    const m = ITEM.exec(item)
    if (!m) return `the ${f.name} "${item}" is not a number, a range, * or a step (names are not taken)`
    const [, , from, to, step] = m
    // "5/15" means different things to different cron dialects: a step needs * or a range before it.
    if (step !== undefined && from !== undefined && to === undefined) {
      return `the ${f.name} "${item}": write the step after * or a range, as in */15 or 5-59/15`
    }
    const lo = from === undefined ? f.min : Number(from)
    const hi = from === undefined ? f.max : to === undefined ? lo : Number(to)
    const by = step === undefined ? 1 : Number(step)
    if (lo < f.min || hi > f.max) return `the ${f.name} must be from ${f.min} to ${f.max}`
    if (lo > hi) return `the ${f.name} "${item}" goes backwards`
    if (by < 1) return `the ${f.name} "${item}" has a step of 0`
    for (let v = lo; v <= hi; v += by) values.add(v)
  }
  return values
}

/** Most days each month can have (February in a leap year). */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** Why a cron line will not do, or undefined if it will. */
export const cronProblem = (line: string): string | undefined => {
  const parts = line.trim().split(/\s+/)
  if (parts.length !== 5) return "a cron line has five fields: minute, hour, day of the month, month, day of the week"
  const sets: Array<ReadonlySet<number>> = []
  for (const [i, part] of parts.entries()) {
    const values = valuesOf(part, FIELDS[i]!)
    if (typeof values === "string") return values
    sets.push(values)
  }
  const [, , days, months] = sets
  // A day of the month no chosen month has would never come, unless days of the week are chosen too (either matches).
  if (parts[2] !== "*" && parts[4] === "*") {
    const longest = Math.max(...[...months!].map((m) => MONTH_DAYS[m - 1]!))
    if (Math.min(...days!) > longest) return "no chosen month has that day, so it would never run"
  }
  return undefined
}
