import type { DashboardPeriod, Tally, TenantId } from "@agent-platform/contracts"
import { DateTime } from "effect"
import { isEnded } from "./run"
import { isAtWork } from "./turns"
import type { Approval, Run } from "./types"

// What a dashboard counts, in plain values: the memory store works it out with `statsOf`, PostgreSQL says the same in
// SQL (`readStats`), and the store's contract test holds the two to each other.

/** What to count: the runs that started, and the approvals asked for, from the first of `bounds` to before the last. */
export interface StatsQuery {
  readonly tenant: TenantId
  /** Where each slot of a chart begins, and where the last one ends: instants, ascending. */
  readonly bounds: ReadonlyArray<string>
  readonly job?: string
  readonly agent?: string
  /** Count trials and tests too. */
  readonly trials: boolean
}

/** What to count of every tenant together. */
export type AllStatsQuery = Pick<StatsQuery, "bounds" | "trials">

export interface ApprovalTally {
  readonly asked: number
  readonly approved: number
  readonly rejected: number
  /** Nobody decided before the run was over. */
  readonly expired: number
  /** The median time to a decision. */
  readonly seconds?: number
}
export interface SlotStats extends Tally {
  readonly approvals: ApprovalTally
}
export interface NamedTally extends Tally {
  /** Empty for the runs of no job. */
  readonly id: string
}
export interface ModelStats {
  readonly provider: string
  readonly model: string
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
}
export interface Stats {
  /** One for each slot, also where nothing happened. */
  readonly slots: ReadonlyArray<SlotStats>
  readonly total: SlotStats
  /** The busiest first. */
  readonly jobs: ReadonlyArray<NamedTally>
  readonly agents: ReadonlyArray<NamedTally>
  readonly models: ReadonlyArray<ModelStats>
  /** Runs that started before this may still lack their times and tokens. None: all are counted. */
  readonly completeFrom?: string
}

/** What a whole installation's runs came to: a line for each tenant, and nothing of its jobs, agents or models. */
export interface AllStats extends Pick<Stats, "slots" | "total" | "completeFrom"> {
  /** Those with runs, the busiest first. */
  readonly tenants: ReadonlyArray<NamedTally>
}
/** From a count in which each run and approval has its tenant's name for its job's. */
export const byTenant = ({ completeFrom, jobs, slots, total }: Stats): AllStats => ({
  slots,
  total,
  tenants: jobs,
  ...(completeFrom === undefined ? {} : { completeFrom })
})

/** What a tenant has going now. A team counts once, as its lead's run. */
export interface Going {
  readonly atWork: number
  readonly queued: number
  readonly waitingApproval: number
  readonly waitingInput: number
  /** Since when the one waiting longest for its turn does, and the approval nobody has decided. */
  readonly queuedSince?: string
  readonly approvalSince?: string
}

const earliest = (all: ReadonlyArray<string | undefined>) =>
  all.reduce((a, b) => a === undefined || (b !== undefined && Date.parse(b) < Date.parse(a)) ? b ?? a : a, undefined)

/**
 * From the tenant's runs that have not ended and its approvals nobody has decided. A team all of whose members at work
 * wait for a person waits as they do (`isAtWork`).
 */
export const goingOf = (runs: ReadonlyArray<Run>, approvals: ReadonlyArray<Approval>): Going => {
  const members = new Map<string, Run[]>()
  for (const r of runs) if (r.parent !== undefined) members.set(r.parent, [...members.get(r.parent) ?? [], r])
  const count = { running: 0, queued: 0, waiting_approval: 0, waiting_input: 0 }
  for (const r of runs) {
    if (r.parent !== undefined || isEnded(r.status)) continue
    const team = members.get(r.id) ?? []
    const status = r.status !== "running" || isAtWork(r, team)
      ? r.status
      : team.some((m) => m.status === "waiting_approval")
      ? "waiting_approval"
      : "waiting_input"
    if (status in count) count[status as keyof typeof count] += 1
  }
  const queuedSince = earliest(runs.filter((r) => r.status === "queued" && !r.parent).map((r) => r.startedAt))
  const approvalSince = earliest(approvals.filter((a) => a.status === "pending").map((a) => a.askedAt))
  return {
    atWork: count.running,
    queued: count.queued,
    waitingApproval: count.waiting_approval,
    waitingInput: count.waiting_input,
    ...(queuedSince === undefined ? {} : { queuedSince }),
    ...(approvalSince === undefined ? {} : { approvalSince })
  }
}

const PERIODS = {
  "24h": { unit: "hour", slots: 24 },
  "7d": { unit: "day", slots: 7 },
  "30d": { unit: "day", slots: 30 },
  "90d": { unit: "day", slots: 90 },
  "12m": { unit: "month", slots: 12 }
} as const satisfies Record<DashboardPeriod, { unit: "hour" | "day" | "month"; slots: number }>

export const stepOf = (period: DashboardPeriod) => PERIODS[period].unit

/**
 * The slots of a period that ends now, the one under way being the last. Days and months are those of the zone, so a day
 * on which its clock changes has 23 or 25 hours.
 */
export const boundsOf = (period: DashboardPeriod, zone: DateTime.TimeZone, nowMs: number): ReadonlyArray<string> => {
  const { slots, unit } = PERIODS[period]
  const last = DateTime.startOf(DateTime.setZone(DateTime.makeUnsafe(nowMs), zone), unit)
  return Array.from(
    { length: slots + 1 },
    (_, i) => new Date(DateTime.toEpochMillis(DateTime.add(last, { [`${unit}s`]: i - slots + 1 }))).toISOString()
  )
}

/** A value that this part of the values is not above, between two of them where it falls there. As `percentile_cont`. */
export const percentile = (values: ReadonlyArray<number>, part: number): number | undefined => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const at = (sorted.length - 1) * part
  const [low, high] = [sorted[Math.floor(at)]!, sorted[Math.ceil(at)]!]
  return low + (high - low) * (at - Math.floor(at))
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type Sheet = Mutable<Omit<Tally, "ends">> & { ends: Record<string, number> }
const blank = (): Sheet => ({ ends: {}, inputTokens: 0, outputTokens: 0 })
const noApprovals: ApprovalTally = { asked: 0, approved: 0, rejected: 0, expired: 0 }
const runsOf = (t: Tally) => Object.values(t.ends).reduce((sum, n) => sum + n, 0)
const byName = (of: ReadonlyMap<string, Sheet>): NamedTally[] =>
  [...of].map(([id, t]) => ({ id, ...t })).sort((a, b) => runsOf(b) - runsOf(a) || (a.id < b.id ? -1 : 1))

/** Where counts are put as they are found, in any order. */
export class StatsSheet {
  readonly slots: Sheet[]
  readonly total = blank()
  readonly approvals: ApprovalTally[]
  allApprovals = noApprovals
  readonly models: ModelStats[] = []
  completeFrom: string | undefined
  private readonly jobs = new Map<string, Sheet>()
  private readonly agents = new Map<string, Sheet>()

  constructor(slots: number) {
    this.slots = Array.from({ length: slots }, blank)
    this.approvals = Array.from({ length: slots }, () => noApprovals)
  }
  private named(of: Map<string, Sheet>, id: string) {
    const known = of.get(id)
    if (known !== undefined) return known
    const made = blank()
    of.set(id, made)
    return made
  }
  job = (id: string) => this.named(this.jobs, id)
  agent = (id: string) => this.named(this.agents, id)

  done(): Stats {
    for (const s of this.slots) {
      this.total.inputTokens += s.inputTokens
      this.total.outputTokens += s.outputTokens
      for (const [end, n] of Object.entries(s.ends)) this.total.ends[end] = (this.total.ends[end] ?? 0) + n
    }
    const tokens = (m: ModelStats) => m.inputTokens + m.outputTokens
    return {
      slots: this.slots.map((s, i) => ({ ...s, approvals: this.approvals[i]! })),
      total: { ...this.total, approvals: this.allApprovals },
      jobs: byName(this.jobs),
      agents: byName(this.agents),
      models: [...this.models].sort((a, b) =>
        tokens(b) - tokens(a) || (`${a.provider}/${a.model}` < `${b.provider}/${b.model}` ? -1 : 1)
      ),
      ...(this.completeFrom === undefined ? {} : { completeFrom: this.completeFrom })
    }
  }
}

/** A run, as a dashboard counts it. */
export interface RunFact {
  readonly startedAt: string
  readonly job: string
  readonly agent: string
  /** A member's: part of its lead's run, but a run of its agent. */
  readonly member: boolean
  readonly trial: boolean
  /** The outcome, or the status of a run that ended without one; `open` while it is going. */
  readonly end: string
  /** From its start to its end, what it waited included. */
  readonly seconds?: number
  readonly usage: ReadonlyArray<ModelStats>
}
export interface ApprovalFact {
  readonly askedAt: string
  readonly job: string
  readonly agent: string
  readonly trial: boolean
  readonly state: "waiting" | "approved" | "rejected" | "expired"
  readonly seconds?: number
}

const secondsOf = (runs: ReadonlyArray<RunFact>): Pick<Tally, "seconds"> => {
  const all = runs.flatMap((r) => r.seconds ?? [])
  const [median, p95] = [percentile(all, 0.5), percentile(all, 0.95)]
  return median === undefined || p95 === undefined ? {} : { seconds: { median, p95 } }
}
const tallyOf = (approvals: ReadonlyArray<ApprovalFact>): ApprovalTally => {
  const n = (state: ApprovalFact["state"]) => approvals.filter((a) => a.state === state).length
  const seconds = percentile(approvals.flatMap((a) => a.seconds ?? []), 0.5)
  return {
    asked: approvals.length,
    approved: n("approved"),
    rejected: n("rejected"),
    expired: n("expired"),
    ...(seconds === undefined ? {} : { seconds })
  }
}

/** Counts the runs and approvals, all of whoever is asked about, as the query asks. */
export const statsOf = (
  q: Omit<StatsQuery, "tenant">,
  runs: ReadonlyArray<RunFact>,
  approvals: ReadonlyArray<ApprovalFact>
): Stats => {
  const times = q.bounds.map((b) => Date.parse(b))
  const slotOf = (at: string) => {
    const ms = Date.parse(at)
    return ms < times.at(-1)! ? times.filter((t) => t <= ms).length - 1 : -1
  }
  const wanted = <F extends { job: string; agent: string; trial: boolean }>(
    facts: ReadonlyArray<F>,
    at: (f: F) => string
  ) =>
    facts.flatMap((f) => {
      const slot = slotOf(at(f))
      const asked = (q.trials || !f.trial) && (q.job === undefined || f.job === q.job) &&
        (q.agent === undefined || f.agent === q.agent)
      return slot >= 0 && asked ? [{ ...f, slot }] : []
    })
  const sheet = new StatsSheet(times.length - 1)
  const all = wanted(runs, (r) => r.startedAt)
  // A team is one run. Asked for one agent, its runs as a member are its runs too.
  const lead = all.filter((r) => !r.member || q.agent !== undefined)
  const put = (t: Sheet, r: Pick<RunFact, "end">) => void (t.ends[r.end] = (t.ends[r.end] ?? 0) + 1)
  for (const r of lead) for (const t of [sheet.slots[r.slot]!, sheet.job(r.job)]) put(t, r)
  for (const r of all) {
    put(sheet.agent(r.agent), r)
    for (const u of r.usage) {
      for (const t of [sheet.slots[r.slot]!, sheet.job(r.job), sheet.agent(r.agent)]) {
        t.inputTokens += u.inputTokens
        t.outputTokens += u.outputTokens
      }
    }
  }
  const usage = all.flatMap((r) => r.usage)
  for (const key of new Set(usage.map((u) => JSON.stringify([u.provider, u.model])))) {
    const [provider, model] = JSON.parse(key) as [string, string]
    const of = usage.filter((u) => u.provider === provider && u.model === model)
    const sum = (f: (u: ModelStats) => number) => of.reduce((n, u) => n + f(u), 0)
    sheet.models.push({
      provider,
      model,
      calls: sum((u) => u.calls),
      inputTokens: sum((u) => u.inputTokens),
      outputTokens: sum((u) => u.outputTokens)
    })
  }
  sheet.slots.forEach((t, i) => Object.assign(t, secondsOf(lead.filter((r) => r.slot === i))))
  Object.assign(sheet.total, secondsOf(lead))
  for (const id of new Set(lead.map((r) => r.job))) {
    Object.assign(sheet.job(id), secondsOf(lead.filter((r) => r.job === id)))
  }
  for (const id of new Set(all.map((r) => r.agent))) {
    Object.assign(sheet.agent(id), secondsOf(all.filter((r) => r.agent === id)))
  }
  const asked = wanted(approvals, (a) => a.askedAt)
  sheet.approvals.forEach((_, i) => sheet.approvals[i] = tallyOf(asked.filter((a) => a.slot === i)))
  sheet.allApprovals = tallyOf(asked)
  return sheet.done()
}
