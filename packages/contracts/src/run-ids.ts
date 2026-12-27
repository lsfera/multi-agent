// What a run's id says: the job it is of, and what tells it from that job's others. The control API makes the ids
// (`domain/run-ids.ts` there, which has the test of both).

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const DIGEST = "[0-9a-f]{32}"
// A schedule's runs are named by Temporal: the schedule's own workflow id (`schedulePrefix`), then the time.
const TIME = "\\d{4}-\\d{2}-\\d{2}T[0-9:.]+Z"
const OF_A_JOB = new RegExp(
  `^(?:(?:run|test)-(.+)-(${UUID})|(?:hook|a2a)-(.+)-(${DIGEST})|(?:@[a-z][a-z0-9-]*\\.)?job-(.+)-(${TIME}))$`
)
/** A trial of an agent, or one of its kept tests. */
const OF_AN_AGENT = new RegExp(`^(?:trial|replay)-.+-(${UUID})$`)
/** A member of a team: its lead's run, the step that asked, and its place among those asked. */
const MEMBER = /(?:\.\d+\.\d+)+$/
/** Enough of a random sign for a person to tell two runs apart. */
const SIGN = 8

export interface RunIdParts {
  /** The job it is of, for a member of a team its lead's. None for a run of no job (a trial, a kept test). */
  readonly job?: string
  /** What tells it from the others: a few signs, or a schedule's time. None when nothing is known of such an id. */
  readonly mark?: string
  /** The id with only those few signs of what is random in it. */
  readonly short: string
}

export const readRunId = (id: string): RunIdParts => {
  const member = MEMBER.exec(id)?.[0] ?? ""
  const lead = id.slice(0, id.length - member.length)
  const [, byPerson, unique, byCall, digest, bySchedule, time] = OF_A_JOB.exec(lead) ?? []
  const random = unique ?? digest ?? OF_AN_AGENT.exec(lead)?.[1]
  const job = byPerson ?? byCall ?? bySchedule
  const sign = time ?? random?.slice(0, SIGN)
  return {
    ...(job === undefined ? {} : { job }),
    ...(sign === undefined ? {} : { mark: `${sign}${member}` }),
    short: random === undefined ? id : `${lead.slice(0, lead.length - random.length)}${sign}${member}`
  }
}

/** The job a run's id names, for a member of a team its lead's. None for a run of no job (a trial, a kept test). */
export const jobOfRun = (id: string): string | undefined => readRunId(id).job
