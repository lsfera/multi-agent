import { peerHost } from "@agent-platform/arc-a2a/peers"
import type { AgentSpec, Skill } from "@agent-platform/arc-llm"
import { Slug } from "@agent-platform/arc-mcp"
import type { PeerDraft } from "@agent-platform/contracts"
import { Schema } from "effect"
import { cronProblem } from "./cron"
import { everyMs, type Job } from "./jobs"

// What an agent, a job and a skill must be, whoever brings them: typed in the console, or read from a pack. Each rule
// looks only at what it is given and answers what is wrong, in words. What also depends on what the tenant has is in
// service/checks.ts.

const DAY = 86_400_000

/** Limits on what may be typed into a console, so one form cannot set up an unbounded or very costly agent. */
export const agentLimits = (s: AgentSpec): string | undefined => {
  if (!Schema.is(Slug)(s.id)) return "the id must be lower case letters, digits and dashes"
  if (s.name.length > 100 || s.description.length > 500) return "the name or description is too long"
  if (s.instructions.length > 8_000) return "the instructions are longer than 8000 characters"
  if (s.tools.length > 20) return "no more than 20 tools"
  if (Object.keys(s.output).length > 20) return "no more than 20 answer fields"
  if (s.limits.maxSteps > 25) return "no more than 25 steps"
  if ((s.limits.maxRepairs ?? 0) > 5) return "no more than 5 repairs"
  if (s.limits.approvalTimeoutMs > 7 * DAY) return "an approval cannot wait more than 7 days"
  if (!["ollama", "anthropic", "openai"].includes(s.model.provider ?? "")) {
    return "choose the model provider: ollama, anthropic or openai"
  }
  if (s.model.id.length > 100 || (s.model.maxTokens ?? 0) > 32_000) return "the model settings are out of range"
  return undefined
}

/**
 * What a team must be, checked whenever its lead or a member is saved: members made here, none with a team or a chat of
 * its own, and no restricted tool anywhere in a team that reads untrusted content, since what one member reads reaches
 * the others through the lead.
 */
export const teamProblem = (
  lead: AgentSpec,
  specs: ReadonlyMap<string, AgentSpec>,
  restricted: ReadonlySet<string>
): string | undefined => {
  const members: AgentSpec[] = []
  for (const id of lead.team ?? []) {
    const member = specs.get(id)
    if (!member) return `${id} is not an agent made in the console, so it cannot be in a team made here`
    if (member.team) return `${id} leads a team, so it cannot be in one`
    if (member.conversation) return `${id} talks with a person, so it cannot be in a team`
    if (member.peers) return `${id} asks peers, so it cannot be in a team`
    members.push(member)
  }
  const all = [lead, ...members]
  // What a member reads reaches the lead, which writes the peer's task.
  if (lead.peers && all.some((a) => a.tools.some((t) => restricted.has(t)))) {
    return `${lead.id} asks peers: neither it nor its team may hold a restricted tool`
  }
  const low = all.find((a) => a.riskTier === "low_trust")
  // The lead too: what it reads, it can write into a member's task.
  const holder = all.find((a) => a.tools.some((t) => restricted.has(t)))
  return low && holder
    ? `${holder.id} holds a restricted tool and ${low.id} is low_trust: they cannot work in one team`
    : undefined
}

/** What the limits look at: a job as the form sends it, or as it is kept. */
type JobFields = Pick<
  Job,
  "name" | "description" | "input" | "manual" | "concurrentRuns" | "schedule" | "push" | "a2a" | "test"
>

const knownTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz })
    return true
  } catch {
    return false
  }
}
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/
/** An event is read whole before its signature can be checked, so how much is read is not the job's to say freely. */
const MAX_EVENT_BYTES = 1024 * 1024
const MAX_FIELD_LENGTH = 2_000

export const jobLimits = (j: JobFields): string | undefined => {
  if (j.name.length > 100 || (j.description ?? "").length > 500) return "the name or description is too long"
  const fields = Object.entries(j.input)
  if (fields.length > 20) return "no more than 20 input fields"
  if (fields.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an input field is too long"
  const expected = Object.entries(j.test?.expect ?? {})
  if (expected.length > 20) return "no more than 20 expected fields"
  if (expected.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an expected field is too long"
  if (!j.manual && !j.schedule && !j.push && !j.a2a) {
    return "choose how the job starts: by hand, on a schedule, by a webhook, by another agent"
  }
  if (
    j.concurrentRuns !== undefined &&
    !(Number.isInteger(j.concurrentRuns) && j.concurrentRuns >= 1 && j.concurrentRuns <= 1_000)
  ) {
    return "a job has from 1 to 1000 runs at work at once"
  }
  if (j.a2a) {
    const fields = Object.keys(j.a2a.input)
    if (j.a2a.clients.length === 0 || j.a2a.clients.length > 10) return "name from 1 to 10 clients"
    if (fields.length > 20) return "no more than 20 fields from a call"
    if (fields.some((f) => !FIELD_NAME.test(f))) return "a field of a call is a name of letters, digits and _"
    if (fields.some((f) => Object.hasOwn(j.input, f))) return "a field of a call has the name of an input"
    if (!Number.isInteger(j.a2a.ratePerMinute) || j.a2a.ratePerMinute < 1 || j.a2a.ratePerMinute > 600) {
      return "a job takes from 1 to 600 calls a minute"
    }
    if (!Number.isInteger(j.a2a.maxConcurrent) || j.a2a.maxConcurrent < 1 || j.a2a.maxConcurrent > 50) {
      return "a job has from 1 to 50 called runs going at once"
    }
    if ((j.a2a.maxStringLength ?? 0) > MAX_FIELD_LENGTH) {
      return `a field of a call is at most ${MAX_FIELD_LENGTH} characters`
    }
  }
  const s = j.schedule
  if (s && (s.every === undefined) === (s.cron === undefined)) {
    return "repeat by an interval or by a cron line, not both"
  }
  if (s?.every !== undefined) {
    if (s.timezone !== undefined) return "an interval has no timezone"
    const ms = everyMs(s.every)
    if (!(ms >= 60_000 && ms <= 365 * DAY)) return "repeat between every 1m and every 365d"
  }
  if (s?.cron !== undefined) {
    const problem = cronProblem(s.cron)
    if (problem) return problem
    if (s.timezone === undefined) return "a cron line needs a timezone"
    if (!knownTimezone(s.timezone)) return `there is no timezone ${s.timezone}`
  }
  if (j.push) {
    const fields = Object.keys(j.push.input)
    if (j.push.eventType.length === 0 || j.push.eventType.length > 200) return "give the event type the hook takes"
    if (fields.length > 20) return "no more than 20 fields from an event"
    if (fields.some((f) => !FIELD_NAME.test(f))) return "an event field is a name of letters, digits and _"
    if (fields.some((f) => Object.hasOwn(j.input, f))) return "an event field has the name of an input"
    if (!Number.isInteger(j.push.ratePerMinute) || j.push.ratePerMinute < 1 || j.push.ratePerMinute > 600) {
      return "a webhook takes from 1 to 600 events a minute"
    }
    if (!Number.isInteger(j.push.maxConcurrent) || j.push.maxConcurrent < 1 || j.push.maxConcurrent > 50) {
      return "a webhook has from 1 to 50 runs going at once"
    }
    if ((j.push.maxStringLength ?? 0) > MAX_FIELD_LENGTH) {
      return `an event field is at most ${MAX_FIELD_LENGTH} characters`
    }
    if ((j.push.maxBodyBytes ?? 0) > MAX_EVENT_BYTES) return "an event is at most 1 MiB"
  }
  return undefined
}

/** A chat needs the person who started it, so nothing else may start one. */
export const startProblem = (job: Pick<Job, "schedule" | "push" | "a2a">, talks: boolean): string | undefined =>
  talks && (job.schedule || job.push || job.a2a)
    ? "an agent that talks with a person is started by hand only"
    : undefined

export const MAX_TENANT_PEERS = 50
const PEER_ID = /^[a-z][a-z0-9-]{0,39}$/
const MAX_PEER_TEXT = 500

/** Why this is no address of a card to keep or to read; nothing when it is one. */
export const cardProblem = (card: string): string | undefined =>
  card.length <= MAX_PEER_TEXT && peerHost(card) !== undefined
    ? undefined
    : "the address of the card must be an http or https address, without a user or password, of at most 500 characters"

/** One agent elsewhere as it is written in the console. Where its token may go is checked against the tenant. */
export const peerProblem = (peer: PeerDraft): string | undefined => {
  const lacks = (text: string) => text === "" || text.length > MAX_PEER_TEXT
  return !PEER_ID.test(peer.id)
    ? "the id must be lower case letters, digits and dashes, 40 at most"
    : cardProblem(peer.card) ??
      (lacks(peer.skill)
        ? "name the skill of the card to ask for, in at most 500 characters"
        : lacks(peer.description)
        ? "say what it does, in at most 500 characters"
        : !Number.isInteger(peer.timeoutSeconds) || peer.timeoutSeconds < 1 || peer.timeoutSeconds > 86_400
        ? "how long a task may take is a whole number of seconds, a day at most"
        : undefined)
}

export const MAX_TENANT_SKILLS = 50
const MAX_SKILL_BYTES = 16 * 1024

export const skillProblem = (skill: Skill): string | undefined =>
  !Schema.is(Slug)(skill.id)
    ? "the id must be lower case letters, digits and dashes"
    : skill.description === "" || skill.text === ""
    ? "a skill has a description and a text"
    : skill.description.length > 500 || /[\r\n]/.test(skill.description)
    ? "the description is one line of at most 500 characters"
    : Buffer.byteLength(skill.text) > MAX_SKILL_BYTES
    ? "the text is larger than 16 KB"
    : undefined
