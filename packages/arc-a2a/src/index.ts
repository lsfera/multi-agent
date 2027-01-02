// The A2A protocol (spec 1.0, JSON-RPC binding), as much of it as the platform speaks: an agent card, SendMessage,
// GetTask, ListTasks and CancelTask. No streaming and no push. This is the only package that imports @a2a-js/sdk;
// everything else uses the narrow shapes here, so a change of protocol or library stays in one place. Nothing here
// decides who may call: the server is given a caller's operations, and the caller has been authenticated already.

import { A2A_PROTOCOL_VERSION, AgentCard, Message, Task, TaskState, taskStateToJSON } from "@a2a-js/sdk"
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client"
import {
  A2A_ERROR_CODE,
  A2AError,
  ContentTypeNotSupportedError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError,
  UnsupportedOperationError,
  VersionNotSupportedError
} from "@a2a-js/sdk/errors"
import { type A2ARequestHandler, JsonRpcTransportHandler, ServerCallContext } from "@a2a-js/sdk/server"

export const PROTOCOL_VERSION: string = A2A_PROTOCOL_VERSION

/** Did the peer itself say no to the request? Then nothing was started by it. */
export const isRefusal = (e: unknown): boolean => e instanceof RequestMalformedError

/** A refusal that is only for now. */
export const isBusy = (e: unknown): boolean => e instanceof RequestMalformedError && e.message.startsWith(BUSY)

/** A peer's card that cannot be used. `why` is our own words: nothing the card says is in it. */
class UnusableCard extends Error {
  constructor(readonly why: string) {
    super(`the peer's card ${why}`)
    this.name = "UnusableCard"
  }
}

// The SDK says a status only in a message, which goes on with what the peer sent: read from its start and no further,
// or, for a card, from its end.
const CALL_STATUS = /^HTTP error for [A-Za-z]+! Status: (\d{3}) /
const CARD_STATUS = /^Failed to fetch Agent Card from \S+: (\d{3})$/

/** A request that got no good answer, said without what the peer sent; nothing for any other error. */
const unanswered = (e: unknown): string | undefined => {
  if (!(e instanceof Error)) return undefined
  if (e.name === "TimeoutError" || e.name === "AbortError") return "no answer in time"
  const call = CALL_STATUS.exec(e.message)?.[1]
  if (call) return `it answered HTTP ${call}`
  const card = CARD_STATUS.exec(e.message)?.[1]
  if (card) return `it answered HTTP ${card} for its card`
  // How Node's fetch fails: the reason is its cause.
  if (!(e instanceof TypeError) || (e.message !== "fetch failed" && e.message !== "terminated")) return undefined
  const cause = e.cause as { code?: unknown; message?: unknown } | undefined
  if (cause?.message === "unexpected redirect") return "it answered with a redirect, which is not followed"
  // As a fetch that keeps to the outside of the network says these (arc-mcp, outbound).
  if (cause?.code === "EBLOCKED") return "its address is inside the network, which is not allowed"
  if (cause?.code === "ETOOLARGE") return "it answered with more than is read"
  // The code only: a message may hold the address, with its query.
  const code = typeof cause?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(cause.code) ? ` (${cause.code})` : ""
  return `the connection failed${code}`
}

/**
 * Why a call to a peer failed, for a log: the kind of failure, in our words and the protocol's. Never a message, data
 * or name that came from the peer, so an error not known here is named by its class only.
 */
export const failureKind = (e: unknown): string => {
  if (isBusy(e)) return "it is busy, and takes no more calls just now"
  if (e instanceof A2AError && "envelopeCode" in e) {
    // The code is as the peer sent it: anything but a short whole number is not repeated.
    const code = e.envelopeCode
    if (typeof code !== "number" || !/^-?\d{1,6}$/.test(String(code))) {
      return "it answered with an error whose code is not one"
    }
    const name = Object.entries(A2A_ERROR_CODE).find(([, c]) => c === code)?.[0]
    return `it answered with the error ${name ? `${name} (${code})` : `code ${code}`}`
  }
  if (e instanceof UnusableCard) return `its card ${e.why}`
  if (e instanceof TaskWithoutId) return "it answered with a task that has no id"
  return unanswered(e) ?? (e instanceof Error ? `the call failed (${e.constructor.name})` : "the call failed")
}

/** Why a card that was answered for could not be made into a client. */
const unusable = (e: unknown): UnusableCard => {
  if (e instanceof SyntaxError) return new UnusableCard("is not JSON")
  if (e instanceof Error && e.message.startsWith("No compatible transport found")) {
    return new UnusableCard("offers no interface that is spoken here")
  }
  return new UnusableCard(`cannot be read (${e instanceof Error ? e.constructor.name : typeof e})`)
}

/** `input_required`: it waits for its caller to answer a question. No end. */
export type A2aState = "working" | "input_required" | "completed" | "canceled" | "rejected" | "failed"

export const ENDED: ReadonlySet<A2aState> = new Set(["completed", "canceled", "rejected", "failed"])

/** A task as the platform sees it. `status`: its own word for how it stands, which says more than the state. */
export interface A2aTask {
  readonly id: string
  readonly contextId: string
  readonly state: A2aState
  readonly status: string
  /** What it answered, once it did. */
  readonly output?: Record<string, unknown> | undefined
  readonly at?: string | undefined
}

/** What a caller sends to start one. `messageId` names the request: the same one again is the same task. */
export interface A2aSend {
  readonly messageId: string
  /** The one data part, or else the one text part. */
  readonly data?: Record<string, unknown> | undefined
  readonly text?: string | undefined
  readonly metadata: Record<string, unknown>
  /** Does the caller wait for the task's end? The protocol's way, unless it asks for an answer at once. */
  readonly waits: boolean
}

/** Which of the caller's tasks to give, already checked. `pageToken` is as the caller sent it: the server's to read. */
export interface A2aList {
  readonly contextId?: string | undefined
  /** `other`: a state of the protocol's that no task here is ever in. */
  readonly state?: A2aState | "other" | undefined
  /** An ISO time in milliseconds: only tasks whose status is this new or newer. */
  readonly since?: string | undefined
  readonly pageSize: number
  readonly pageToken?: string | undefined
  /** With their answers. */
  readonly artifacts: boolean
}

export interface A2aPage {
  readonly tasks: ReadonlyArray<A2aTask>
  /** Empty on the last page. */
  readonly nextPageToken: string
  /** The size used, which may be under the one asked for. */
  readonly pageSize: number
  readonly totalSize: number
}

export type RefusalKind = "invalid" | "busy" | "not_found" | "not_cancelable"

/** How our server begins the message of a refusal that is only for now: the protocol has no error for it. */
const BUSY = "busy: "

/** How an operation says no in the protocol's own terms. Anything else thrown is an internal error. */
export class A2aRefusal extends Error {
  constructor(readonly kind: RefusalKind, message: string) {
    super(message)
    this.name = "A2aRefusal"
  }
}

export interface A2aOps {
  send(request: A2aSend): Promise<A2aTask>
  get(id: string): Promise<A2aTask>
  list(request: A2aList): Promise<A2aPage>
  cancel(id: string): Promise<A2aTask>
}

const STATE = {
  working: "TASK_STATE_WORKING",
  input_required: "TASK_STATE_INPUT_REQUIRED",
  completed: "TASK_STATE_COMPLETED",
  canceled: "TASK_STATE_CANCELED",
  rejected: "TASK_STATE_REJECTED",
  failed: "TASK_STATE_FAILED"
} as const

const toTask = (t: A2aTask) =>
  Task.fromJSON({
    id: t.id,
    contextId: t.contextId,
    status: { state: STATE[t.state], ...(t.at ? { timestamp: t.at } : {}) },
    artifacts: t.output ? [{ artifactId: "result", name: "result", parts: [{ data: t.output }] }] : [],
    metadata: { status: t.status }
  })

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const PAGE_SIZE = { absent: 50, max: 100 } as const
const RFC_3339 = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/

const stateNamed = (state: TaskState): A2aList["state"] => {
  if (state === TaskState.TASK_STATE_UNSPECIFIED) return undefined
  if (state === TaskState.UNRECOGNIZED) throw new A2aRefusal("invalid", "the status is not a task state")
  return (Object.keys(STATE) as A2aState[]).find((s) => STATE[s] === taskStateToJSON(state)) ?? "other"
}

/** The first millisecond that is not before the time given: status times are said in whole milliseconds. */
const sinceOf = (given: string): string => {
  const [, day, fraction = ""] = RFC_3339.exec(given) ?? []
  const ms = Date.parse(given) + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0)
  // A date takes the 30th of February for a day in March, and a year 0 is none to a database.
  const real = day !== undefined && !Number.isNaN(ms) && new Date(day).toISOString().startsWith(day)
  const at = real ? new Date(ms).toISOString() : ""
  if (!/^(?!0000)\d{4}-/.test(at)) throw new A2aRefusal("invalid", "statusTimestampAfter is not a time (RFC 3339)")
  return at
}

const listRequest = (params: Parameters<A2ARequestHandler["listTasks"]>[0]): A2aList => {
  const pageSize = params.pageSize ?? PAGE_SIZE.absent
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE.max) {
    throw new A2aRefusal("invalid", `pageSize is a whole number from 1 to ${PAGE_SIZE.max}`)
  }
  const state = stateNamed(params.status)
  return {
    ...(params.contextId ? { contextId: params.contextId } : {}),
    ...(state ? { state } : {}),
    ...(params.statusTimestampAfter === undefined ? {} : { since: sinceOf(params.statusTimestampAfter) }),
    pageSize,
    ...(params.pageToken ? { pageToken: params.pageToken } : {}),
    artifacts: params.includeArtifacts === true
  }
}

const refused = async <A>(run: () => Promise<A>): Promise<A> => {
  try {
    return await run()
  } catch (e) {
    if (!(e instanceof A2aRefusal)) throw e
    if (e.kind === "not_found") throw new TaskNotFoundError(e.message)
    if (e.kind === "not_cancelable") throw new TaskNotCancelableError(e.message)
    throw new RequestMalformedError(e.kind === "busy" ? `${BUSY}${e.message}` : e.message)
  }
}

const unsupported = () => Promise.reject(new UnsupportedOperationError("this server does not do that"))
const noPush = () => Promise.reject(new PushNotificationNotSupportedError("this server sends no push notifications"))

const handlerFor = (ops: A2aOps): A2ARequestHandler =>
  ({
    sendMessage: (params: Parameters<A2ARequestHandler["sendMessage"]>[0]) =>
      refused(async () => {
        const message = params.message
        if (!message?.messageId) throw new A2aRefusal("invalid", "a message with a messageId is needed")
        if (message.taskId) {
          // One that is not there, or not the caller's, is said to be so first.
          await ops.get(message.taskId)
          throw new UnsupportedOperationError("a task takes no further messages")
        }
        // Each task has a context of its own. The protocol wants a caller's refused rather than quietly replaced.
        if (message.contextId) throw new A2aRefusal("invalid", "a task here has its own context: send no contextId")
        if (message.parts.some((p) => p.content?.$case === "raw" || p.content?.$case === "url")) {
          throw new ContentTypeNotSupportedError("send data or text: this server takes no files")
        }
        const part = message.parts.length === 1 ? message.parts[0]?.content : undefined
        if (part?.$case !== "data" && part?.$case !== "text") {
          throw new A2aRefusal("invalid", "send one part, data or text")
        }
        if (part.$case === "data" && !isObject(part.value)) throw new A2aRefusal("invalid", "data is an object")
        const task = await ops.send({
          messageId: message.messageId,
          ...(part.$case === "data" ? { data: part.value as Record<string, unknown> } : { text: part.value }),
          metadata: { ...params.metadata, ...message.metadata },
          waits: params.configuration?.returnImmediately !== true
        })
        return toTask(task)
      }),
    getTask: (params: { id: string }) => refused(async () => toTask(await ops.get(params.id))),
    cancelTask: (params: { id: string }) => refused(async () => toTask(await ops.cancel(params.id))),
    getAgentCard: unsupported,
    getAuthenticatedExtendedAgentCard: unsupported,
    // eslint-disable-next-line require-yield
    sendMessageStream: async function*() {
      throw new UnsupportedOperationError("this server does not stream")
    },
    // eslint-disable-next-line require-yield
    resubscribe: async function*() {
      throw new UnsupportedOperationError("this server does not stream")
    },
    listTasks: (params: Parameters<A2ARequestHandler["listTasks"]>[0]) =>
      refused(async () => {
        const request = listRequest(params)
        const page = await ops.list(request)
        // The library writes an empty token and a total of 0 all the same, and leaves an empty list of answers out.
        const tasks = page.tasks.map(({ output, ...t }) => toTask(request.artifacts ? { ...t, output } : t))
        return { ...page, tasks }
      }),
    createTaskPushNotificationConfig: noPush,
    getTaskPushNotificationConfig: noPush,
    listTaskPushNotificationConfigs: noPush,
    deleteTaskPushNotificationConfig: noPush
  }) as unknown as A2ARequestHandler

/** Is this the version spoken here? A patch number says nothing of the protocol, so 1.0.1 is 1.0. */
const isSpoken = (version: string | undefined): boolean =>
  version?.match(/^(\d+\.\d+)(?:\.\d+)?$/)?.[1] === PROTOCOL_VERSION

/** Answers one JSON-RPC request. `version` is what the caller gave as `A2A-Version`: only 1.0 is spoken. */
export const serveRpc = async (ops: A2aOps, body: unknown, version: string | undefined): Promise<object> => {
  if (!isSpoken(version)) {
    const id = isObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null
    return {
      jsonrpc: "2.0",
      id,
      error: JsonRpcTransportHandler.mapToJSONRPCError(
        new VersionNotSupportedError(`send the header A2A-Version: ${PROTOCOL_VERSION}`)
      )
    }
  }
  // Parsed JSON that is not an object (null, a number, a list, a string) is no request: not for the library to meet.
  if (!isObject(body)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }
  const answer = await new JsonRpcTransportHandler(handlerFor(ops)).handle(
    body,
    new ServerCallContext({ requestedVersion: PROTOCOL_VERSION })
  )
  if (Symbol.asyncIterator in answer) {
    // A streaming method: ask for its first event, which is the refusal.
    try {
      await (answer as AsyncGenerator).next()
    } catch (e) {
      const id = (typeof body.id === "string" || typeof body.id === "number") ? body.id : null
      return { jsonrpc: "2.0", id, error: JsonRpcTransportHandler.mapToJSONRPCError(e) }
    }
    throw new Error("a stream was started")
  }
  return answer
}

/** The card of one skill, reached at `url` with a bearer token. */
export const agentCard = (card: {
  readonly name: string
  readonly description: string
  readonly url: string
  readonly version: string
  readonly skill: { readonly id: string; readonly name: string; readonly description: string }
}): object =>
  AgentCard.toJSON(AgentCard.fromJSON({
    name: card.name,
    description: card.description,
    version: card.version,
    supportedInterfaces: [{ url: card.url, protocolBinding: "JSONRPC", protocolVersion: PROTOCOL_VERSION }],
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json"],
    skills: [{ ...card.skill, tags: ["job"] }]
  })) as object

/** Another server's card, with this address to call it at: for a server that passes its calls on. */
export const callableAt = (card: string, url: string): string => {
  const read = JSON.parse(card) as { supportedInterfaces?: object[] }
  return JSON.stringify({ ...read, supportedInterfaces: read.supportedInterfaces?.map((i) => ({ ...i, url })) })
}

type JsonParts = ReadonlyArray<{ readonly data?: unknown; readonly text?: unknown }>

const textOf = (parts: JsonParts): string =>
  parts.flatMap((p) => typeof p.text === "string" && p.text !== "" ? [p.text] : []).join("\n")

/** What parts say: the first data object, else data of another shape as `{ data }`, else the text. */
const answerOf = (parts: JsonParts, text: string): Record<string, unknown> | undefined => {
  const data = parts.map((p) => p.data).filter((d) => d !== undefined && d !== null)
  const object = data.find(isObject)
  if (object) return object
  if (data.length > 0) return { data: data[0] }
  return text ? { text } : undefined
}

/** A task sent that cannot be read or stopped later, and that the record would not take: no answer that can be used. */
class TaskWithoutId extends Error {
  constructor() {
    super("the peer's task has no id")
    this.name = "TaskWithoutId"
  }
}

/** A peer may answer a simple request with a message and no task: that is its answer, and the end. */
const fromMessage = (message: Message): A2aTask => {
  const json = Message.toJSON(message) as {
    messageId?: string
    taskId?: string
    contextId?: string
    parts?: JsonParts
  }
  const parts = json.parts ?? []
  const output = answerOf(parts, textOf(parts))
  return {
    // For the record only: a task that has ended is neither read nor stopped.
    id: json.taskId || json.messageId || crypto.randomUUID(),
    contextId: json.contextId ?? "",
    state: "completed",
    status: "message",
    ...(output ? { output } : {})
  }
}

/** `asked`: the id a read or a stop asked for, which is the task's when the answer names none. */
const fromTask = (task: Task, asked?: string): A2aTask => {
  const json = Task.toJSON(task) as {
    id?: string
    contextId?: string
    status?: { state?: string; timestamp?: string; message?: { parts?: JsonParts } }
    artifacts?: Array<{ parts?: JsonParts }>
    metadata?: Record<string, unknown>
  }
  const taskId = json.id || asked
  if (!taskId) throw new TaskWithoutId()
  const state = (Object.keys(STATE) as A2aState[]).find((s) => STATE[s] === json.status?.state)
  const results = json.artifacts?.flatMap((a) => a.parts ?? []) ?? []
  const said = json.status?.message?.parts ?? []
  // Without data its answer is its text, which some agents say in their last status and not as a result. A question
  // is asked there too.
  const text = state === "completed" ? textOf(results) || textOf(said) : ""
  const output = state === "input_required"
    ? answerOf(said, textOf(said)) ?? answerOf(results, textOf(results))
    : answerOf(results, text)
  return {
    id: taskId,
    contextId: json.contextId ?? "",
    // A state not named above is not an end: submitted, and one this side does not know. So is auth required, on
    // purpose: the peer may get the permission from someone over there and go on by itself, and the protocol (7.6)
    // has its caller keep asking.
    state: state ?? "working",
    status: typeof json.metadata?.status === "string" ? json.metadata.status : json.status?.state ?? "unknown",
    ...(output ? { output } : {}),
    ...(json.status?.timestamp ? { at: json.status.timestamp } : {})
  }
}

/** What a card says, for a person who is about to add the agent: its own words, shortened. Never to be followed. */
export type CardReading =
  | {
    readonly ok: true
    readonly name: string
    readonly description: string
    /** It asks its callers for a token. */
    readonly wantsToken: boolean
    readonly skills: ReadonlyArray<{ readonly id: string; readonly name: string; readonly description: string }>
  }
  | { readonly ok: false; readonly reason: "not_a_card" | "not_spoken" | "another_host" }

const CARD_LIMITS = { name: 100, description: 500, skills: 50, skillId: 500 } as const

/** As much of a text as is shown: never half of a character that takes two. */
const shortened = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined
  return value.length <= max ? value : value.slice(0, /[\ud800-\udbff]/.test(value.charAt(max - 1)) ? max - 1 : max)
}

/** A requirement that names no scheme lets anyone in. As 1.0 writes one (`schemes`), and as the version before did. */
const asksNothing = (requirement: unknown) =>
  !isObject(requirement) ||
  Object.keys(isObject(requirement.schemes) ? requirement.schemes : requirement).length === 0

const skillsOf = (skills: readonly unknown[]) => {
  const named = new Map<string, { id: string; name: string; description: string }>()
  for (const s of skills) {
    if (named.size === CARD_LIMITS.skills) break
    // A skill is asked for by its id, so one too long to be saved cannot be: it is left out, not shortened.
    if (!isObject(s) || typeof s.id !== "string" || !s.id || s.id.length > CARD_LIMITS.skillId) continue
    if (named.has(s.id)) continue
    named.set(s.id, {
      id: s.id,
      name: shortened(s.name, CARD_LIMITS.name) || shortened(s.id, CARD_LIMITS.name)!,
      description: shortened(s.description, CARD_LIMITS.description) ?? ""
    })
  }
  return [...named.values()]
}

/** What the card found at `cardUrl` says, or why an agent of it could not be called. */
export const readingOf = (body: string, cardUrl: string): CardReading => {
  const no = (reason: "not_a_card" | "not_spoken" | "another_host") => ({ ok: false as const, reason })
  let card: unknown
  try {
    card = JSON.parse(body)
  } catch {
    return no("not_a_card")
  }
  if (!isObject(card) || typeof card.name !== "string" || !Array.isArray(card.skills)) return no("not_a_card")
  const interfaces = (Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : []).filter(isObject)
    .filter((i) => typeof i.protocolBinding === "string" && i.protocolBinding.toUpperCase() === "JSONRPC")
  const spoken = (i: Record<string, unknown>) => typeof i.protocolVersion === "string" && isSpoken(i.protocolVersion)
  if (!interfaces.some(spoken)) return no("not_spoken")
  // The one the client would call: the last of exactly the version it speaks, or else the first.
  const called = [...interfaces].reverse().find((i) => i.protocolVersion === PROTOCOL_VERSION) ?? interfaces[0]!
  const to = typeof called.url === "string" && URL.canParse(called.url) ? new URL(called.url) : undefined
  // The client calls the card's own origin and no other, as the token would go along.
  if (!to || to.origin !== new URL(cardUrl).origin || to.username || to.password) return no("another_host")
  const requirements = card.securityRequirements ?? card.security
  return {
    ok: true,
    name: shortened(card.name, CARD_LIMITS.name)!,
    description: shortened(card.description, CARD_LIMITS.description) ?? "",
    wantsToken: Array.isArray(requirements) && requirements.length > 0 && !requirements.some(asksNothing),
    skills: skillsOf(card.skills)
  }
}

/**
 * A client of one peer: reads its card from `cardUrl` and calls it, sending the bearer token, when there is one, with
 * every request. `fetchImpl` also lets the caller check where each request goes.
 */
export const a2aClient = async (
  { cardUrl, fetchImpl = fetch, skill, token }: {
    cardUrl: string
    /** Absent: it is asked without one, and no request says who asks. */
    token?: string | undefined
    /** The skill the card must offer. */
    skill?: string
    fetchImpl?: typeof fetch
  }
) => {
  const { origin } = new URL(cardUrl)
  const authorized = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    // The card says where to call: an address elsewhere would be sent the token.
    const given = input instanceof Request ? input.url : input
    if (!URL.canParse(given)) return Promise.reject(new UnusableCard("gives an address that is not one"))
    const to = new URL(given)
    if (to.origin !== origin) return Promise.reject(new UnusableCard("points to another host"))
    const headers = new Headers(init?.headers)
    if (token === undefined) headers.delete("authorization")
    else headers.set("authorization", `Bearer ${token}`)
    // A redirect would take the token to wherever it points.
    return fetchImpl(input, { ...init, headers, redirect: "error" })
  }) as typeof fetch
  // These and no others: the library's own defaults also speak HTTP+JSON, with the plain fetch, to wherever a card says.
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: authorized })],
    cardResolver: new DefaultAgentCardResolver({ fetchImpl: authorized })
  })
  const client = await factory.createFromUrl(cardUrl, "").catch((e: unknown) => {
    // A card that could not be fetched is not a card that is wrong.
    throw unanswered(e) === undefined ? unusable(e) : e
  })
  if (skill !== undefined && !(await client.getAgentCard()).skills.some((s) => s.id === skill)) {
    throw new UnusableCard(`does not offer the skill ${skill}`)
  }
  return {
    send: async (
      request: {
        readonly messageId: string
        readonly metadata: Record<string, unknown>
      } & ({ readonly data: Record<string, unknown> } | { readonly text: string })
    ): Promise<A2aTask> => {
      const answer = await client.sendMessage({
        tenant: "",
        message: Message.fromJSON({
          messageId: request.messageId,
          role: "ROLE_USER",
          parts: ["data" in request ? { data: request.data } : { text: request.text }],
          metadata: request.metadata
        }),
        // Unless told otherwise a peer answers once the task has ended, long after this request was given up.
        configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true },
        metadata: undefined
      })
      return "messageId" in answer ? fromMessage(answer) : fromTask(answer)
    },
    get: async (id: string): Promise<A2aTask> => fromTask(await client.getTask({ tenant: "", id }), id),
    cancel: async (id: string): Promise<A2aTask> =>
      fromTask(await client.cancelTask({ tenant: "", id, metadata: undefined }), id)
  }
}
export type A2aClient = Awaited<ReturnType<typeof a2aClient>>
