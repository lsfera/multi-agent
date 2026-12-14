// The box's contract as tests: the shapes of contracts/schema/box.v1.schema.json and the cases of
// contracts/conformance/box.v1. Nothing here knows how a box is written: give it a way to drive one.
import { Ajv2020 } from "ajv/dist/2020"
import { readFileSync } from "node:fs"
import type { Server } from "node:http"
import { createRequire } from "node:module"
import { expect, it } from "vitest"

export interface Exchange {
  reply: unknown
  method: string
  path: string
  body?: string
  bytes?: number
}
export interface Outcome {
  status: number
  text: string
  asked: Array<{ path: string; key: boolean; body: any }>
}
/** Sends one request to a box whose model is the stand-in. */
export type Drive = (exchange: Exchange) => Promise<Outcome>

interface Harness {
  standIn: () => Server
  drive: (model: string, box: string, exchange: Exchange) => Promise<Outcome>
}
export const harness = createRequire(import.meta.url)("./harness.cjs") as Harness

const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8"))

const schema = read("schema/box.v1.schema.json")
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true })
ajv.addSchema(schema)

/** What keeps a value from fitting one of the contract's shapes. */
export const misfit = (shape: string, value: unknown): string[] => {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${shape}`)!
  return validate(value) ? [] : validate.errors!.map((e) => `${shape}${e.instancePath} ${e.message}`)
}

export interface Case {
  name: string
  /** A JSON merge patch (RFC 7396) over the base invocation. */
  change?: unknown
  /** The exact bytes to send instead, where reading them as data would lose what the case is about. */
  send?: string
  method?: string
  path?: string
  /** A body of this many bytes of filler. */
  bytes?: number
  /** What the stand-in model answers; the base reply when absent. */
  model?: unknown
  expect: { status: number; retryable?: boolean; proposal?: unknown; response?: unknown; body?: unknown }
  /** The exact body the box must post to the model. */
  asked?: unknown
  /** For a request the box must turn away: whether the schema alone says so too. */
  schema?: "rejects" | "cannot say"
}

const base = read("conformance/box.v1/base.json")
export const cases: Record<"prompts" | "answers" | "requests", Case[]> = {
  prompts: read("conformance/box.v1/prompts.json").map((c: any) => ({ expect: { status: 200 }, ...c })),
  answers: read("conformance/box.v1/answers.json"),
  requests: read("conformance/box.v1/requests.json")
}
export const all = Object.values(cases).flat()

const merge = (target: unknown, patch: unknown): unknown => {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch
  const out: Record<string, unknown> = target !== null && typeof target === "object" && !Array.isArray(target)
    ? { ...target }
    : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key]
    else out[key] = merge(out[key], value)
  }
  return out
}

/** The invocation a case sends, as data. */
export const invocationOf = (c: Case): any =>
  c.send === undefined ? merge(base.invocation, c.change ?? {}) : JSON.parse(c.send)

/** Whether the case is a POST of an invocation at all, rather than a route, a size or broken text. */
export const sendsInvocation = (c: Case) => c.path === undefined && c.bytes === undefined && c.send !== "{"

// The order of a tool's parameters is the order the model reads them in, which equality of objects does not see.
const order = (chat: any) => chat.tools.map((t: any) => Object.keys(t.function.parameters.properties))

export const run = async (drive: Drive, c: Case) => {
  const body = c.send ?? JSON.stringify(invocationOf(c))
  const { status, text, asked } = await drive({
    reply: c.model ?? base.model,
    method: c.method ?? "POST",
    path: c.path ?? "/invocations",
    ...(c.bytes === undefined ? { body } : { bytes: c.bytes })
  })
  const answer = JSON.parse(text)
  expect({ status, ...(status === 200 ? {} : { retryable: answer.retryable }) }).toEqual({
    status: c.expect.status,
    ...(c.expect.status === 200 ? {} : { retryable: c.expect.retryable })
  })
  if (c.expect.body !== undefined) return void expect(answer).toEqual(c.expect.body)

  // A request turned away never reaches the model; anything else reaches it once, for there is no retry in a box.
  const reaches = status === 200 || (c.model !== undefined && sendsInvocation(c))
  expect(asked.length).toBe(reaches ? 1 : 0)
  expect(misfit(status === 200 ? "Answer" : "Refusal", answer)).toEqual([])
  if (c.expect.response !== undefined) expect(answer.call.response).toEqual(c.expect.response)
  if (c.expect.proposal !== undefined) expect(answer.proposal).toEqual(c.expect.proposal)
  if (!reaches) return

  const [posted] = asked
  expect(posted!.path.endsWith("/chat/completions")).toBe(true)
  expect(posted!.key).toBe(false)
  expect(misfit("ChatRequest", posted!.body)).toEqual([])
  if (c.asked !== undefined) {
    expect(posted!.body).toEqual(c.asked)
    expect(order(posted!.body)).toEqual(order(c.asked))
  }
  if (status !== 200) return
  // What the box says it asked is what it asked.
  const { model, messages, tools, max_tokens } = posted!.body
  const { spec } = invocationOf(c)
  expect(answer.call.request).toEqual({
    ...(spec.model.provider ? { provider: spec.model.provider } : {}),
    model,
    system: messages[0].content,
    user: messages[1].content,
    tools: tools.map((t: any) => ({
      name: t.function.name,
      description: t.function.description,
      inputSchema: t.function.parameters
    })),
    maxTokens: max_tokens,
    ...(spec.model.effort ? { effort: spec.model.effort } : {})
  })
}

/** One test for every case, against the box `drive` reaches. */
export const itKeepsTheContract = (drive: () => Drive, timeout = 20_000) =>
  it.each(all)("keeps the contract: $name", async (c) => run(drive(), c), timeout)
