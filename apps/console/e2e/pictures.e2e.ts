import { type APIRequestContext, expect, type Page, test } from "@playwright/test"
import { fileURLToPath } from "node:url"

// The pictures of the user manual (docs/images), taken of the console with its sample data:
//   pnpm --filter @agent-platform/console pictures
// Take them again when a page they show looks different, and look at each before it is committed.

const picture = (name: string) => fileURLToPath(new URL(`../../../docs/images/${name}.png`, import.meta.url))

test.use({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 1.5, colorScheme: "light" })

/** Signed in, and on a page of the console. */
const at = async (page: Page, displayName: string, hash: string) => {
  await page.goto("/")
  await page.getByRole("button", { name: displayName }).click()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
  await page.goto(`/${hash}`)
}

test("approving", async ({ page }) => {
  await at(page, "Alice (approver)", "#/approvals")
  await expect(page.getByRole("button", { name: "Approve", exact: true }).first()).toBeVisible()
  await page.screenshot({ path: picture("approving"), clip: { x: 0, y: 0, width: 1100, height: 620 } })
})

/** What a worker would report of a made-up run: `start` seconds ago, and each step when it says. */
const worker = (request: APIRequestContext, id: string, agentId: string, start: number) => {
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()
  const report = async (path: string, data: unknown) => {
    const response = await request.post(`http://localhost:8787/internal/${path}`, {
      headers: { "x-ingest-token": "dev-ingest" },
      data
    })
    expect(response.status(), await response.text()).toBe(200)
  }
  let n = 0
  const event = (after: number, more: Record<string, unknown>) =>
    report("events", { id: `${id}:${++n}`, runId: id, ts: ago(start - after), attempt: 1, ...more })
  return {
    is: (status: string, more: Record<string, unknown> = {}) =>
      report("runs", {
        id,
        tenant: "acme",
        agentId,
        requester: "bob",
        startedAt: ago(start),
        summary: {},
        status,
        ...more
      }),
    asked: (input: Record<string, unknown>) => event(0, { kind: "input", agentId, requester: "bob", input }),
    /** The model chose what to do next, after so many seconds, in so many milliseconds. */
    thought: (after: number, step: number, durationMs: number, proposal: Record<string, unknown>) =>
      event(after, {
        kind: "model",
        step,
        durationMs,
        proposal,
        calls: [{
          model: "stand-in",
          system: "You answer questions about orders.",
          user: "",
          tools: [],
          ranIn: "worker",
          durationMs,
          response: { text: "", stop: "end", usage: { inputTokens: 900 + 300 * step, outputTokens: 60 } }
        }]
      }),
    called: async (after: number, step: number, tool: string, args: Record<string, unknown>, result: unknown) => {
      const call = { step, tool, attempt: 1 }
      await event(after, {
        ...call,
        kind: "tool_call",
        args,
        sideEffect: "read",
        approved: false,
        idempotencyKey: `${id}:${step}:${tool}`
      })
      await event(after + 0.6, { ...call, kind: "tool_result", ok: true, result, durationMs: 600 })
    },
    said: (after: number, step: number, text: string) =>
      event(after, { kind: "message", step, from: "agent", text, waitMs: 1_800_000 })
  }
}
const order = { order: "1042", status: "at the depot", address: "without a house number" }

test("a chat beside its run", async ({ page, request }) => {
  const id = "run-order-help-5b1f0c52-6aa7-489b-8a3f-e4eecb1c3f30"
  const chat = worker(request, id, "order-help", 20)
  await chat.is("running")
  await chat.asked({ message: "Where is order 1042?" })
  await chat.thought(2, 1, 1_900, { type: "tool", tool: "orders.find", args: { order: "1042" } })
  await chat.called(2.2, 1, "orders.find", { order: "1042" }, order)
  await chat.said(5, 2, "It is at the depot: its address has no house number. Which one is it?")
  await chat.is("waiting_input")
  await at(page, "Bob (operator)", `#/chat/${id}`)
  await expect(page.getByText("Which one is it?").first()).toBeVisible()
  await page.screenshot({ path: picture("chat") })
})

test("a run's page", async ({ page, request }) => {
  const id = "run-late-orders-9d27c1e4-6aa7-489b-8a3f-e4eecb1c3f30"
  const run = worker(request, id, "order-help", 300)
  await run.is("running")
  await run.asked({ since: "2026-12-20", region: "north" })
  await run.thought(2, 1, 1_900, { type: "tool", tool: "orders.late", args: { region: "north" } })
  await run.called(2.2, 1, "orders.late", { region: "north" }, { orders: ["1042", "1057"] })
  await run.thought(5, 2, 2_100, { type: "tool", tool: "orders.find", args: { order: "1042" } })
  await run.called(5.1, 2, "orders.find", { order: "1042" }, order)
  await run.thought(9, 3, 3_000, { type: "finish", output: { late: 2, waiting_for_an_address: ["1042"] } })
  await run.is("succeeded", { outcome: "succeeded" })
  await at(page, "Bob (operator)", `#/runs/${id}`)
  await expect(page.getByRole("heading", { name: "Event history" })).toBeVisible()
  await page.screenshot({ path: picture("run") })
})

// Only its first chart: a run made up for an earlier day still ends now, by the store's clock, so how long it took is not
// a number to show.
test("the dashboard", async ({ page, request }) => {
  const made: Array<Promise<void>> = []
  for (let day = 1; day < 30; day++) {
    for (let n = 0; n < 3 + (day * 5) % 4; n++) {
      const run = worker(request, `run-made-up-${day}-${n}`, "order-help", day * 86_400 - n * 1_800)
      const [status, outcome] = (day * 3 + n) % 11 === 0
        ? ["failed", "step_limit"] as const
        : (day + n) % 7 === 0
        ? ["cancelled", "rejected"] as const
        : ["succeeded", "succeeded"] as const
      made.push(run.is("running").then(() => run.is(status, { outcome })))
    }
  }
  await Promise.all(made)
  await at(page, "Mia (manager)", "#/dashboard?period=30d")
  const chart = page.locator(".card", { has: page.getByRole("heading", { name: "How runs ended" }) })
  await expect(chart).toContainText("Went wrong")
  await chart.screenshot({ path: picture("dashboard") })
})

test("a pack's preview", async ({ page }) => {
  await at(page, "Carol (tenant admin)", "#/packs")
  await page.getByLabel("pack shelf-desk", { exact: true }).getByRole("button", { name: "Preview and install" }).click()
  const form = page.getByLabel("install shelf-desk")
  await form.getByLabel("Address of the shelves API").fill("https://api.parcels.example/v1")
  await form.getByRole("button", { name: "Preview" }).click()
  await expect(form.getByLabel("preview")).toContainText("Job acme-empty-shelves")
  await form.screenshot({ path: picture("pack") })
})

test("admitting a job", async ({ page }) => {
  await at(page, "Mia (manager)", "#/jobs")
  const card = page.getByLabel("job refund-check")
  await card.getByRole("button", { name: "Admit to catalog" }).click()
  await card.getByLabel("view operator").check()
  await card.getByLabel("run operator").check()
  await card.screenshot({ path: picture("admitting") })
})

test("the tenant's limits", async ({ page }) => {
  await at(page, "Carol (tenant admin)", "#/settings")
  await expect(page.getByText("How much one call may move")).toBeVisible()
  await page.screenshot({ path: picture("limits"), clip: { x: 0, y: 0, width: 1100, height: 560 } })
})
