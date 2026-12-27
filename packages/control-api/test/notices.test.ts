import { staticSecrets } from "@agent-platform/arc-config"
import { SettingsViewSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { type Approval, createApp, demoUsers, DevAuthenticator } from "../src"
import { approvalId, jobId, runId, tenantId } from "../src/domain/ids"
import { noticeOf } from "../src/domain/notices"
import { manualRunId } from "../src/domain/run-ids"
import { noScopes } from "../src/domain/scopes"
import { chatChannels } from "../src/edge/channel"
import { RecordingController } from "../src/edge/controller"
import { freshStore } from "./support/store"

const approval = (n: number, over: Partial<Approval> = {}): Approval => ({
  id: approvalId(`appr-run-${n}-1`),
  runId: runId(`run-${n}`),
  tenant: tenantId("acme"),
  requester: "dave.demo@example.com",
  amount: 120,
  status: "pending",
  tool: "stripe.createInvoice",
  toolDescription: "Makes an invoice",
  summary: { customer: "C-77" },
  ...over
})

describe("the message", () => {
  const now = Date.parse("2026-12-27T14:00:00Z")
  const askedAt = "2026-12-27T13:50:00.000Z"
  it("says what waits, by when, and where to answer", () => {
    const id = manualRunId(jobId("refund-requests"), "7d8a1c52-9f0e-4a53-8a34-0d3a5d1c2b11")
    expect(noticeOf([approval(1, { runId: id, askedAt, waitMs: 3_600_000 })], now, "https://agents.example.com/"))
      .toBe([
        "An approval waits for an answer:",
        "• `stripe.createInvoice`, amount 120, job refund-requests, answer by 14:50 UTC",
        "https://agents.example.com/#/approvals"
      ].join("\n"))
  })
  it("leaves out what is not known, and names the day when it is another", () => {
    expect(noticeOf([approval(1, { amount: 0 }), approval(2, { askedAt, waitMs: 7 * 86_400_000 })], now)).toBe([
      "2 approvals wait for an answer:",
      "• `stripe.createInvoice`",
      "• `stripe.createInvoice`, amount 120, answer by 2027-01-03 13:50 UTC"
    ].join("\n"))
    expect(noticeOf([approval(1, { askedAt, waitMs: Number.MAX_SAFE_INTEGER })], now)).not.toContain("answer by")
  })
  it("names ten at most", () => {
    const lines = noticeOf(Array.from({ length: 12 }, (_, n) => approval(n)), now).split("\n")
    expect(lines).toHaveLength(12)
    expect([lines[0], lines.at(-1)]).toEqual(["12 approvals wait for an answer:", "and 2 more"])
  })
  it("holds no content and no person, and calls nobody", () => {
    const text = noticeOf([approval(1, { tool: "<!channel>&" })], now)
    expect(text).toContain("&lt;!channel&gt;&amp;")
    for (const left of ["dave", "C-77", "Makes an invoice"]) expect(text).not.toContain(left)
  })
})

// A chat's end of it: takes messages at each path, and answers as told.
type Answer = (response: ServerResponse, request: IncomingMessage) => void
const ok: Answer = (response) => response.end("ok")
const said: Array<{ to: string; text: string }> = []
const answers = new Map<string, Answer>()
const chat = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    said.push({ to: request.url!, text: JSON.parse(body).text })
    ;(answers.get(request.url!) ?? ok)(response, request)
  })
})
await new Promise<void>((resolve) => chat.listen(0, "127.0.0.1", resolve))
const at = `http://127.0.0.1:${(chat.address() as AddressInfo).port}`
afterAll(() => {
  chat.closeAllConnections()
  chat.close()
})
afterEach(() => {
  vi.useRealTimers()
  said.length = 0
  answers.clear()
})

const setup = async () => {
  const { pool, store } = await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: new RecordingController(),
    ingestToken: "ingest",
    channels: chatChannels(staticSecrets({ "acme-chat": [`${at}/acme`], "globex-chat": [`${at}/globex`] })),
    consoleUrl: "https://agents.example.com",
    scopes: {
      ...noScopes,
      tenants: {
        acme: { teams: [], secrets: [], approvalsChannel: "acme-chat" },
        globex: { teams: [], secrets: [], approvalsChannel: "globex-chat" },
        quiet: { teams: [], secrets: [] },
        unset: { teams: [], secrets: [], approvalsChannel: "nobody-set-it" }
      }
    }
  })
  const ask = (a: Approval) => Effect.runPromise(store.insertApprovalIfAbsent(a))
  const texts = (to: string) => said.filter((s) => s.to === to).map((s) => s.text)
  /** What the page of a tenant's settings says of its channel. */
  const channelOf = async (who: string) => {
    const answer = await app.request("/api/settings", {
      headers: { authorization: `Bearer ${devAuth.issue(who, Date.now())}` }
    })
    return (Schema.decodeUnknownSync(SettingsViewSchema)(await answer.json())).channel
  }
  return { app, store, ask, texts, pool, channelOf }
}

describe("telling a tenant's channel", () => {
  it("tells of what waits in one message, once, and each tenant of its own", async () => {
    const { app, ask, texts } = await setup()
    await app.tellOfApprovals()
    expect(said).toEqual([]) // nothing waits
    await ask(approval(1))
    await ask(approval(2, { tool: "office.sendReminder", amount: 0 }))
    await ask(approval(3, { tenant: tenantId("globex"), tool: "stock.order" }))
    await ask(approval(4, { tenant: tenantId("quiet") }))
    await ask(approval(5, { tenant: tenantId("unset") }))
    await app.tellOfApprovals()
    expect(texts("/acme")).toHaveLength(1)
    expect(texts("/acme")[0]).toMatch(
      /^2 approvals wait for an answer:\n• `stripe\.createInvoice`, .*\n• `office\.sendReminder`\n/
    )
    expect(texts("/globex")).toEqual([expect.stringContaining("• `stock.order`")])
    await ask(approval(6, { tool: "stripe.refund" }))
    await app.tellOfApprovals()
    await app.tellOfApprovals()
    expect(texts("/acme").slice(1)).toEqual([
      "An approval waits for an answer:\n• `stripe.refund`, amount 120\nhttps://agents.example.com/#/approvals"
    ])
    expect(said).toHaveLength(3)
  })

  it("says nothing of one that was answered, or whose run has ended", async () => {
    const { app, ask, store } = await setup()
    await ask(approval(1))
    await ask(approval(2))
    await Effect.runPromise(
      store.decideApproval({
        ...approval(1),
        status: "approved",
        decidedBy: "alice",
        decidedAt: "2026-12-27T14:00:00Z"
      })
    )
    await Effect.runPromise(store.upsertRun({
      id: runId("run-2"),
      tenant: tenantId("acme"),
      agentId: "clerk",
      status: "cancelled",
      startedAt: "2026-12-27T13:00:00.000Z",
      requester: "dave",
      summary: {}
    }))
    await app.tellOfApprovals()
    expect(said).toEqual([])
  })

  it("tries a channel that takes none again later, a little less often each time, and then tells it all", async () => {
    const { app, ask, texts } = await setup()
    answers.set("/acme", (response) => response.writeHead(500).end())
    await ask(approval(1))
    await app.tellOfApprovals()
    await app.tellOfApprovals()
    expect(texts("/acme")).toHaveLength(1)
    const start = Date.now()
    vi.useFakeTimers({ toFake: ["Date"] })
    const round = async (seconds: number) => {
      vi.setSystemTime(start + seconds * 1000)
      await app.tellOfApprovals()
      return texts("/acme").length
    }
    expect(await round(12)).toBe(2)
    expect(await round(24)).toBe(2) // twenty seconds, after the second
    await ask(approval(2))
    answers.delete("/acme")
    expect(await round(34)).toBe(3)
    expect(texts("/acme").at(-1)).toMatch(/^2 approvals wait/)
    expect(await round(60)).toBe(3)
  })

  it("says in the tenant's settings whether it has one, and that it takes no message", async () => {
    const { app, ask, channelOf, pool } = await setup()
    expect(await channelOf("carol")).toEqual({ untold: 0 })
    answers.set("/acme", (response) => response.writeHead(500).end())
    await ask(approval(1))
    await app.tellOfApprovals()
    expect(await channelOf("carol")).toEqual({ untold: 0 }) // it may go through in a moment
    await pool.query("UPDATE approvals SET asked_at = now() - interval '2 minutes'")
    const late = await channelOf("carol")
    expect(late).toEqual({ untold: 1, since: expect.any(String) })
    expect(Date.now() - Date.parse(late!.since!)).toBeGreaterThan(100_000)
  })

  it("does not let a channel that hangs hold up another's", async () => {
    const { app, ask, texts } = await setup()
    answers.set("/acme", () => {}) // no answer, ever
    await ask(approval(1))
    await ask(approval(2, { tenant: tenantId("globex") }))
    const started = Date.now()
    const round = app.tellOfApprovals()
    await vi.waitFor(() => expect(texts("/globex")).toHaveLength(1), 2_000)
    await round
    expect(Date.now() - started).toBeLessThan(9_000)
  }, 15_000)
})

describe("what is said of a message that did not arrive", () => {
  const secret = "T024/B7/hush"
  const reasonOf = (address: string | undefined) =>
    Effect.runPromise(
      Effect.flip(chatChannels(staticSecrets(address === undefined ? {} : { chat: [address] })).say("chat", "hello"))
    ).then((e) => e.reason)

  it("never holds the address, which is all that somebody needs to write there", async () => {
    answers.set(`/${secret}`, (response) => response.writeHead(404).end("no such hook"))
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve))
    const nobody = (closed.address() as AddressInfo).port
    await new Promise((resolve) => closed.close(resolve))
    expect(await reasonOf(`${at}/${secret}`)).toBe("the channel answered 404")
    expect(await reasonOf(`http://127.0.0.1:${nobody}/${secret}`)).toBe("ECONNREFUSED")
    expect(await reasonOf(`http://no-such-host.invalid/${secret}`)).toMatch(/^E[A-Z_]+$/)
    expect(await reasonOf(secret)).toBe("it is not an address")
    expect(await reasonOf("file:///etc/passwd")).toBe("it is not an address")
    expect(await reasonOf(undefined)).toBe("it is not set")
  })

  it("does not follow a channel to somewhere else", async () => {
    answers.set("/moved", (response) => response.writeHead(307, { location: `${at}/elsewhere` }).end())
    expect(await reasonOf(`${at}/moved`)).toBe("the channel answered 307")
    expect(said.map((s) => s.to)).toEqual(["/moved"])
  })
})
