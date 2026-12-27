import { jobOfRun } from "./run-ids"
import type { Approval } from "./types"

// What a tenant's chat channel is told of the approvals that wait: ids, amounts and times only, as whoever reads the
// channel may not be allowed to read the runs.

/** How many approvals one message names; of the others it says how many they are. */
const NAMED = 10

/** After this long an approval should have been told of: rounds are 10 s apart, and a message gets 5 s. */
export const LATE_MS = 60_000

/** What a chat would read as a link, or as somebody to call. */
const plain = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** By when a run wants its answer: the time, with the day when it is not today. In UTC, as a channel has no place. */
const byWhen = ({ askedAt, waitMs }: Approval, now: number) => {
  if (askedAt === undefined || waitMs === undefined) return undefined
  const up = Date.parse(askedAt) + waitMs
  if (!(up <= 8.64e15)) return undefined // no calendar has that day
  const [day, time = ""] = new Date(up).toISOString().split("T")
  return `${day === new Date(now).toISOString().slice(0, 10) ? "" : `${day} `}${time.slice(0, 5)} UTC`
}

/**
 * The message for some approvals, in the order in which they are given. `consoleUrl`: where people open the console;
 * without it the message leads nowhere.
 */
export const noticeOf = (approvals: ReadonlyArray<Approval>, now: number, consoleUrl?: string): string => {
  const more = approvals.length - NAMED
  return [
    approvals.length === 1 ? "An approval waits for an answer:" : `${approvals.length} approvals wait for an answer:`,
    ...approvals.slice(0, NAMED).map((a) => {
      const [job, by] = [jobOfRun(a.runId), byWhen(a, now)]
      return `• ${
        [
          // As code: a chat makes a link of a name with a dot in it where the end is some country's.
          a.tool === undefined ? "an action" : `\`${plain(a.tool).replaceAll("`", "")}\``,
          ...(a.amount === 0 ? [] : [`amount ${a.amount}`]),
          ...(job === undefined ? [] : [`job ${plain(job)}`]),
          ...(by === undefined ? [] : [`answer by ${by}`])
        ].join(", ")
      }`
    }),
    ...(more > 0 ? [`and ${more} more`] : []),
    ...(consoleUrl === undefined ? [] : [`${consoleUrl.replace(/\/+$/, "")}/#/approvals`])
  ].join("\n")
}
