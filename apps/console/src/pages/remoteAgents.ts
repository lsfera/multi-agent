import {
  PeerClassificationSchema,
  type PeerDraft,
  type PeersView,
  type PeerView,
  ReadCardResultSchema
} from "@agent-platform/contracts"
import { Schema } from "effect"
import { freeId, slug } from "../forms"

// Adding a remote agent, as a form. What a card fills in is marked with the card's address, so that it counts only while
// the address is that one; what a person writes stays, whatever the address.

const Written = Schema.Struct({ text: Schema.String, from: Schema.NullOr(Schema.String) })
export type Written = typeof Written.Type
/** Written by a person, or saved. */
export const own = (text: string): Written => ({ text, from: null })

export const FormSchema = Schema.Struct({
  card: Schema.String,
  /** The secret chosen as its token; empty: no token. */
  secret: Schema.String,
  id: Written,
  skill: Written,
  description: Written,
  /** Empty until a person says. */
  classification: Schema.Union([Schema.Literal(""), PeerClassificationSchema]),
  time: Schema.String,
  unit: Schema.Literals(["minutes", "hours"])
})
export type Form = typeof FormSchema.Type

/** What was asked, a card at an address with a token, and what came of it: an answer, or why the API gave none. */
export const ReadSchema = Schema.Struct({
  card: Schema.String,
  secret: Schema.String,
  result: Schema.NullOr(ReadCardResultSchema),
  error: Schema.NullOr(Schema.String)
})
export type Read = typeof ReadSchema.Type

type Keys = PeersView["keys"]

const DAY = 86_400
const ID = /^[a-z][a-z0-9-]{0,39}$/

const timeOf = (seconds: number): Pick<Form, "time" | "unit"> =>
  seconds % 3600 === 0
    ? { time: String(seconds / 3600), unit: "hours" }
    // Two places give every second back.
    : { time: String(Number((seconds / 60).toFixed(2))), unit: "minutes" }

/** The time for a task in seconds; nothing for one that cannot be saved. */
export const secondsOf = ({ time, unit }: Form): number | undefined => {
  const typed = Number(time.trim())
  const seconds = Math.round(typed * (unit === "hours" ? 3600 : 60))
  return typed > 0 && seconds >= 1 && seconds <= DAY ? seconds : undefined
}

/** The form for a new one, or filled in with the one that is changed. */
export const formOf = (saved: PeerView | null): Form => ({
  card: saved?.card ?? "",
  secret: saved?.secret ?? "",
  id: own(saved?.id ?? ""),
  skill: own(saved?.skill ?? ""),
  description: own(saved?.description ?? ""),
  classification: saved?.classification ?? "",
  ...timeOf(saved?.timeoutSeconds ?? 600)
})

/** The host of a card's address, as a token is permitted for it; empty for what is no address. */
export const hostOf = (card: string): string => {
  const url = URL.canParse(card.trim()) ? new URL(card.trim()) : undefined
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url.hostname
    : ""
}

/** What counts of a value now: nothing of what the card at another address filled in. */
export const kept = ({ from, text }: Written, form: Form): string =>
  from === null || from === form.card.trim() ? text : ""

/** Whether the token chosen may be sent to the host of the address. One that may not is never quietly left out. */
export const keyFits = (form: Form, keys: Keys): boolean => {
  const host = hostOf(form.card)
  return form.secret === "" || host === "" || keys.some((k) => k.secret === form.secret && k.hosts.includes(host))
}

/** What still has to be said before it can be saved. `taken`: the ids a new one may not have. */
export const missingOf = (form: Form, keys: Keys, taken: ReadonlyArray<string>): ReadonlyArray<string> => {
  const id = kept(form.id, form)
  return [
    hostOf(form.card) === "" && "the address of its agent card",
    !keyFits(form, keys) && "a token that may be sent to this host, or No token",
    id === ""
      ? "an id"
      : !ID.test(id)
      ? "an id of small letters, digits and dashes that begins with a letter, 40 at most"
      : taken.includes(id) && "an id no remote agent has",
    kept(form.skill, form).trim() === "" && "a skill",
    kept(form.description, form).trim() === "" && "what your agents are told",
    form.classification === "" && "what may be sent to it",
    secondsOf(form) === undefined && "a time for a task, 24 hours at most"
  ].filter((x) => typeof x === "string")
}

/** What is sent to be saved; nothing while something is missing. */
export const draftOf = (form: Form, keys: Keys, taken: ReadonlyArray<string>): PeerDraft | undefined => {
  const { classification, secret } = form
  const timeoutSeconds = secondsOf(form)
  if (missingOf(form, keys, taken).length > 0 || classification === "" || timeoutSeconds === undefined) return undefined
  return {
    id: kept(form.id, form),
    card: form.card.trim(),
    skill: kept(form.skill, form).trim(),
    description: kept(form.description, form).trim(),
    classification,
    timeoutSeconds,
    ...(secret === "" ? {} : { secret })
  }
}

/** The card's name as an id nobody has: it begins with a letter, and leaves room for a number. */
export const idFrom = (name: string, taken: ReadonlyArray<string>) =>
  freeId(slug(name).replace(/^[^a-z]+/, "").slice(0, 37).replace(/-+$/, ""), taken)

/** A card read at the address of the form: it names the remote agent, until a person does. */
export const withCard = (form: Form, card: { readonly name: string }, taken: ReadonlyArray<string>): Form =>
  form.id.from === null && form.id.text !== ""
    ? form
    : { ...form, id: { text: idFrom(card.name, taken), from: form.card.trim() } }

/** A skill chosen from the card: what the agents are told starts as its words, unless a person has written their own. */
export const withSkill = (
  form: Form,
  skill: { readonly id: string; readonly description: string }
): Form => {
  const from = form.card.trim()
  const mine = form.description.from === null && form.description.text.trim() !== ""
  return {
    ...form,
    skill: { text: skill.id, from },
    description: mine ? form.description : { text: skill.description, from }
  }
}

/**
 * The answer to show, and to use: none that was read for another address than the form's. A card stays when a token is
 * chosen after it, as it asks for; a failure was of the token it was read with.
 */
export const shown = (read: Read | null, form: Form): Read | null =>
  read !== null && read.card === form.card.trim() && (read.result?.ok === true || read.secret === form.secret)
    ? read
    : null

/** What a person is told once it is saved: the next step. `usedBy`: the agents that name it already. */
export const savedText = (id: string, usedBy: ReadonlyArray<string>) =>
  usedBy.length === 0
    ? `Saved ${id}. Next: name it in an agent, under Agents, so that the agent may ask it.`
    : `Saved ${id}. If you changed anything, a manager has to admit the jobs whose agent asks it again.`
