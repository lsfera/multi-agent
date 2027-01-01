import type {
  HostInstall,
  InstallationNow,
  JobView,
  ListedRun,
  Me,
  PeerClassificationSchema,
  PluginView,
  ReadCardResult,
  Role,
  Run,
  TriedOperation
} from "@agent-platform/contracts"
import { readRunId } from "@agent-platform/contracts"

// What the platform holds, in the words of the person reading it. Names a program uses stay beside them where someone
// has to match them with a file or a log.

/** A count with its noun: "1 tool", "3 tools". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The first line of a long text, to say what is in it while it is folded away. */
export const firstLine = (text: string): string => text.trim().split("\n", 1)[0]!.slice(0, 160)

/** A field's name as words: `orderId` and `order_id` are both "Order id". */
export const fieldText = (key: string): string => {
  const words = key.replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll(/[_.-]+/g, " ").trim().toLowerCase()
  return words === "" ? key : words[0]!.toUpperCase() + words.slice(1)
}

/**
 * An amount as a person writes it: thousands apart, and cents only when there are any. Never rounded, since it is what
 * somebody approves. The currency is the tool's.
 */
export const amountText = (amount: number): string =>
  amount.toLocaleString(undefined, {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 20
  })

/** A value of a summary: only the amount is written as one, since another number may be an id or a year. */
export const valueText = (key: string, value: string | number): string =>
  key === "amount" && typeof value === "number" ? amountText(value) : String(value)

const TRY_FAILURE: Readonly<Record<Extract<TriedOperation, { ok: false }>["reason"], string>> = {
  refused: "The API refused the call",
  timeout: "The API did not answer within 3 seconds.",
  unreachable: "The API could not be reached: check its address.",
  too_large: "The answer is too long for an agent. Keep only some of its fields.",
  unreadable_answer:
    "The answer is not JSON, so its fields cannot be picked out. Keep all of it, or use another operation.",
  blocked_address:
    "The address leads into a private network, or is not https. Whoever runs the workers has to allow it (REST_INTERNAL_HOSTS).",
  no_key: "There is no key to send: whoever runs the workers has to give them the secret this API uses.",
  bad_arguments: "These values make no safe address. Check what goes in the path.",
  changed: "The API was changed meanwhile. Reload the page and try again.",
  unanswered: "No worker of your organization took this up within 40 seconds. Ask whoever runs them.",
  failed: "The worker could not make the call. Its log says why."
}
/** What a refusal with this status mostly means for whoever set the API up. */
const REFUSED: Readonly<Record<number, string>> = {
  401: "the key is missing or wrong",
  403: "the key may not do this",
  404: "nothing is at this address, or there is no such thing",
  429: "it has had too many calls"
}
/** Why a test call of a saved API gave no answer, and what to do about it. */
export const tryFailureText = ({ reason, status }: Extract<TriedOperation, { ok: false }>): string => {
  if (status === undefined) return TRY_FAILURE[reason]
  const why = REFUSED[status] ?? (status >= 500 ? "it has a fault of its own" : undefined)
  return `${TRY_FAILURE[reason]} with ${status}${why ? `: ${why}` : ""}.`
}

const CARD_FAILURE: Readonly<Record<Extract<ReadCardResult, { ok: false }>["reason"], string>> = {
  refused: "It would not give its card. Check the address and the token.",
  timeout: "It did not answer in time. Try again in a while.",
  unreachable: "It could not be reached: check the address, and that the other platform is up.",
  too_large: "Its card is longer than 256 KB, which is not read. Ask whoever runs it for a shorter one.",
  not_a_card:
    "What is at this address is not an agent card. Give the card's own address, which often ends in /.well-known/agent-card.json.",
  not_spoken: "It offers no A2A 1.0 over JSON-RPC, so it cannot be asked from here. Ask whoever runs it.",
  another_host:
    "Its card leads to another host than its own, which is not followed. Ask whoever runs it for one that stays on its host.",
  blocked_address:
    "The address leads into a private network, or is not https. Give a public https address, or have whoever runs the workers allow it (REST_INTERNAL_HOSTS).",
  no_key: "There is no token to send: whoever runs the workers has to give them the secret you chose.",
  unanswered: "No worker of your organization took this up within 40 seconds. Ask whoever runs them.",
  failed: "The worker could not read the card. Its log says why."
}
/** What the status of a card that was not given mostly means, and what to do. */
const cardRefused = (status: number): string | undefined =>
  status === 401 || status === 403
    ? "it wants a token, or the one chosen is wrong. Choose the one they gave you, and read it again."
    : status === 404
    ? "there is no card at this address. Check it."
    : status === 429
    ? "it has had too many calls. Try again in a while."
    : status >= 500
    ? "it has a fault of its own. Try again in a while."
    : status >= 300 && status < 400
    ? "it sends elsewhere, which is not followed. Give the address the card is at."
    : undefined
/** Why the card at an address was not read, and what to do about it. */
export const cardFailureText = ({ reason, status }: Extract<ReadCardResult, { ok: false }>): string => {
  if (reason !== "refused" || status === undefined) return CARD_FAILURE[reason]
  const why = cardRefused(status)
  return why === undefined
    ? `It answered ${status} instead of its card. Check the address.`
    : `It answered ${status}: ${why}`
}

const SENT: Readonly<Record<typeof PeerClassificationSchema.Type, string>> = {
  public: "public: only what anyone may see",
  internal: "internal: what is for your organization",
  confidential: "confidential: what only some of your people may see",
  restricted: "restricted: your most sensitive, and no agent of low trust may ask it"
}
/** What may be sent to a remote agent, in words. */
export const classificationText = (c: typeof PeerClassificationSchema.Type): string => SENT[c]

/** A number of seconds as hours, minutes and seconds. */
export const durationText = (seconds: number): string =>
  [
    [Math.floor(seconds / 3600), "hour"] as const,
    [Math.floor(seconds % 3600 / 60), "minute"] as const,
    [seconds % 60, "second"] as const
  ].filter(([n]) => n > 0).map(([n, unit]) => count(n, unit)).join(" ")

/** A role's name as words. */
export const roleText = (role: Role): string => role.replaceAll("_", " ")

const STATUS: Readonly<Record<string, string>> = {
  queued: "waiting for its turn",
  waiting_approval: "waiting for approval",
  waiting_input: "waiting for an answer"
}
/** A status or an outcome as words. */
export const statusText = (status: string): string => STATUS[status] ?? status.replaceAll("_", " ")

/** Why a run ended as it did, when its status alone does not say. */
export const whyEnded = (run: Run): string | undefined =>
  run.outcome === undefined || run.outcome === run.status ? undefined : statusText(run.outcome)

/** What a run was started with: what tells two runs of one job apart. One value speaks for itself, several are named. */
export const aboutRun = (run: ListedRun): string => {
  const values = Object.entries(run.about ?? {}).map(([key, value]) =>
    [fieldText(key), typeof value === "boolean" ? (value ? "yes" : "no") : valueText(key, value)] as const
  )
  return values.length === 1 ? values[0]![1] : values.map(([name, value]) => `${name}: ${value}`).join(" · ")
}

/**
 * What a run is called: its job's name, or its agent's for a member of a team and a trial. `mark`: the few signs that
 * tell it from the others. An id nothing is known of stands as it is.
 */
export const runName = (
  run: Pick<Run, "id" | "agentId" | "parent">,
  jobs: ReadonlyArray<{ readonly id: string; readonly name: string }>
): { readonly name: string; readonly mark?: string } => {
  const { job, mark } = readRunId(run.id)
  if (mark === undefined) return { name: run.id }
  const name = job === undefined || run.parent !== undefined
    ? run.agentId
    : jobs.find((j) => j.id === job)?.name ?? job
  return { name, mark }
}

const PROVIDERS: Readonly<Record<string, string>> = { anthropic: "Anthropic", openai: "OpenAI" }

type MoveState = NonNullable<Me["move"]>["state"]
const MOVE: Readonly<Record<MoveState, string>> = {
  paused:
    "Your organization is being moved to another installation. Nothing can be started or changed here until that is done; runs under way still finish, and their approvals can be answered.",
  arriving: "Your organization is being moved here. Nothing can be started or changed until that is done.",
  moved: "Your organization has moved. What you see here is how it was then, and nothing can be started or changed."
}
/** What a person is told while their organization does not work here. The address it works at now follows `moved`. */
export const moveText = (state: MoveState): string => MOVE[state]

const STANDS: Readonly<Record<InstallationNow["moves"][number]["state"], string>> = {
  paused: "paused here, to be moved away",
  arriving: "arriving here, not at work yet",
  opening: "at work here, its schedules still to be made",
  moved: "moved away, its data here not erased yet"
}
/** Where a tenant that is moved stands, for whoever moves it. */
export const moveStateText = (state: InstallationNow["moves"][number]["state"]): string => STANDS[state]

/** What a key setting is for. */
export const slotText = (slot: string): string => {
  const model = /^llm\.([^.]+)\.apiKey$/.exec(slot)?.[1]
  if (model !== undefined) return `Model key: ${PROVIDERS[model] ?? model}`
  const database = /^db\.(.+)\.url$/.exec(slot)?.[1]
  if (database !== undefined) return `Database login: ${database}`
  const server = /^mcp\.([^.]+)\.(.+)$/.exec(slot)
  if (server !== null) return `Catalog server ${server[1]}: ${server[2]}`
  return slot
}

type Confinement = NonNullable<PluginView["confinement"]>
const REACH: Readonly<Record<Confinement["network"], string>> = {
  closed: "the platform's workers and the other installed servers: no internet and no database",
  open: "the internet, and any other system the machine it runs on can reach",
  platform: "the platform's own network, with its database, and the internet"
}
/** What an installed server can get to by itself, whatever its tools say they do. */
export const reachText = (c: Confinement): string => REACH[c.network]
const processors = (n: number): string =>
  n === 1 ? "one processor" : n < 1 ? `${Math.round(n * 100)}% of a processor` : `${n} processors`
/** Its share of the machine it runs on. */
export const shareText = (c: Confinement): string =>
  `${c.memoryMb} MB of memory and ${processors(c.cpus)}. It cannot write to its disk.`

/** How a server stands on one machine, or on them all. */
export const installText = (g: Pick<HostInstall, "phase" | "healthy">): string =>
  g.phase === "failed"
    ? "install failed"
    : g.phase !== "ready"
    ? "installing"
    : g.healthy === false
    ? "not answering"
    : "installed"
/** One machine's line where there are several: what it has, or that nothing is heard of it, and what is wrong. */
export const machineText = (h: HostInstall): string =>
  `${h.host}: ${h.away ? "nothing heard of this machine" : installText(h)}${h.detail ? `: ${h.detail}` : ""}`
/** For a server that runs, but not on every machine: on how many it does. */
export const partlyInstalled = (hosts: readonly HostInstall[]): string | undefined => {
  const up = hosts.filter((h) => !h.away && installText(h) === "installed").length
  return up > 0 && up < hosts.length ? `installed on ${up} of ${hosts.length} machines` : undefined
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const
const whole = (field: string) => /^\d{1,2}$/.test(field) ? Number(field) : undefined

/** The common cron lines as words; undefined for one that is better read as it is written. */
export const cronText = (cron: string): string | undefined => {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return undefined
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string]
  if (month !== "*") return undefined
  const everyDay = day === "*" && weekday === "*"
  const step = /^\*\/(\d{1,2})$/.exec(minute)?.[1]
  if (step !== undefined) return everyDay && hour === "*" ? `every ${count(Number(step), "minute")}` : undefined
  const m = whole(minute)
  if (m === undefined) return undefined
  const mm = String(m).padStart(2, "0")
  if (hour === "*") return everyDay ? `every hour at ${mm} minutes past` : undefined
  const h = whole(hour)
  if (h === undefined) return undefined
  const at = `at ${String(h).padStart(2, "0")}:${mm}`
  if (everyDay) return `every day ${at}`
  if (day === "*" && weekday === "1-5") return `Monday to Friday ${at}`
  const one = whole(weekday)
  if (day === "*" && one !== undefined && one <= 7) return `every ${DAYS[one % 7]} ${at}`
  const date = whole(day)
  return weekday === "*" && date !== undefined ? `on day ${date} of every month ${at}` : undefined
}

const EVERY: Readonly<Record<string, string>> = { s: "second", m: "minute", h: "hour", d: "day" }

/** When a schedule runs, as words; a cron line beyond the common ones stays as it is written. */
export const scheduleText = (schedule: NonNullable<JobView["schedule"]>): string => {
  if (schedule.cron !== undefined) {
    const said = cronText(schedule.cron)
    const zone = schedule.timezone === undefined ? "" : ` (${schedule.timezone})`
    return `${said ?? `cron ${schedule.cron}`}${zone}`
  }
  const every = /^(\d+)([smhd])$/.exec(schedule.every ?? "")
  return every === null ? `every ${schedule.every ?? ""}` : Number(every[1]) === 1
    ? `every ${EVERY[every[2]!]}`
    : `every ${count(Number(every[1]), EVERY[every[2]!]!)}`
}
