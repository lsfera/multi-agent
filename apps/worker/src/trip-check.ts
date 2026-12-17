import type { RunDetail } from "@agent-platform/control-api"
import { type Call, signIn } from "./client"

// The team trip asked of a live model, with a script in place of the two people: Dave asks in the chat, Alice approves
// every request. Then it says which of the facts the use case asks for held, read from the run records and never from
// what a model says of itself. Needs `pnpm demo trip` running. For a demo only: it approves without looking.
//   pnpm --filter @agent-platform/worker trip-check

const REQUEST = "Ana and Ben are going to the Yarra Jazz Week in Melbourne. Pick a travel day that is not a public "
  + "holiday, find each the cheapest economy flight, and invoice them."
const MINUTES = 30
const ENDED = ["succeeded", "failed", "cancelled"]

type Event = RunDetail["events"][number]

const dave = await signIn("dave")
const alice = await signIn("alice")
const detail = (call: Call, id: string) => call<RunDetail>(`/api/runs/${id}`)
const membersOf = (d: RunDetail) => d.events.flatMap((e) => e.kind === "delegation" ? e.tasks : [])

const started = Date.now()
const { runId } = await dave<{ runId: string }>("/api/jobs/trip-chat/run", { message: REQUEST })
console.log(`run ${runId}`)

// A run is known once its worker has reported it, a moment after it is started.
const reported = async (): Promise<RunDetail> => {
  for (;;) {
    try {
      return await detail(dave, runId)
    } catch (e) {
      if (Date.now() - started > 60_000) throw e
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
}
let lead = await reported()
let replies = 0
const said = new Set<string>()
while (!ENDED.includes(lead.run.status) && Date.now() - started < MINUTES * 60_000) {
  await new Promise((r) => setTimeout(r, 2_000))
  lead = await detail(dave, runId).catch(() => lead)
  const runs = [lead]
  for (const m of membersOf(lead)) {
    const found = await detail(alice, m.runId).catch(() => undefined)
    if (found) runs.push(found)
    if (!said.has(m.runId)) console.log(`  ${m.agent} (${m.runId}): ${m.task}`)
    said.add(m.runId)
  }
  for (const a of runs.flatMap((r) => r.approvals).filter((a) => a.status === "pending" && !said.has(a.id))) {
    await alice(`/api/approvals/${a.id}/decision`, { approved: true })
    said.add(a.id)
    console.log(`  approved ${a.tool} (${a.amount})`)
  }
  const question = lead.reply?.question
  if (lead.run.status === "waiting_input" && question !== undefined && !said.has(`q${question}`)) {
    said.add(`q${question}`)
    const asked = [...lead.events].reverse().find((e) => e.kind === "message" && e.from === "agent")
    console.log(`  asked: ${asked && "text" in asked ? asked.text : ""}`)
    replies += 1
    // A second question after being told to go on is where a person would give up.
    if (replies > 2) break
    await dave(`/api/runs/${runId}/messages`, {
      text: replies === 1 ? "Yes, go ahead. You have everything you need from me." : "Thanks, that is all.",
      question
    })
  }
}

const members: Array<{ agent: string; task: string; runId: string; detail: RunDetail | undefined }> = []
for (const m of membersOf(lead)) members.push({ ...m, detail: await detail(dave, m.runId).catch(() => undefined) })
const events = (agent?: string) =>
  members.filter((m) => !agent || m.agent === agent).flatMap((m) => m.detail?.events ?? [])

/** The calls of a tool that were answered, with their arguments. */
const answered = (tool: string) =>
  members.flatMap((m) => {
    const all: ReadonlyArray<Event> = m.detail?.events ?? []
    return all.flatMap((e) =>
      e.kind === "tool_call" && e.tool === tool &&
        all.some((r) => r.kind === "tool_result" && r.ok && r.tool === tool && r.step === e.step)
        ? [{ run: m.detail!, args: e.args }]
        : []
    )
  })

const invoices = answered("travel.createInvoice")
const travellers = invoices.map((i) => String(i.args.travellerName).split(" ")[0]).sort()
const flights = invoices.map((i) => /^FL-([a-z_]+)-melbourne-(\d{4}-\d{2}-\d{2})-(\d)$/.exec(String(i.args.flightId)))
const span = (m: { detail?: RunDetail | undefined }) => {
  const at = (m.detail?.events ?? []).map((e) => Date.parse(e.ts))
  return [Math.min(...at), Math.max(...at)] as const
}
const fares = members.filter((m) => m.agent === "fares").map(span)

// What the lead told the person at the end.
const answer = lead.events.reduce((said, e) => {
  const made = e.kind === "model" && "proposal" in e ? e.proposal : undefined
  return made?.type === "finish" ? String((made.output as { answer?: unknown }).answer ?? "") : said
}, "")
/** What a tool answered, in every member run. */
const results = (tool: string) =>
  events().flatMap((e) => e.kind === "tool_result" && e.ok && e.tool === tool ? [JSON.stringify(e.result)] : [])
const links = results("travel.createInvoice").flatMap((r) => r.match(/http:[^"\\]*\/invoices\/INV-\d+/g) ?? [])
// Each search lists its fares cheapest first.
const cheapest = results("skiplagged.searchFlights").flatMap((r) => /\| A\$([\d,]+)/.exec(r)?.[1] ?? [])
const quoted = [...answer.matchAll(/open market:\s*A\$\s*([\d,]+)/gi)].map((m) => m[1]!)

const facts: Array<[string, boolean]> = [
  ["the travellers were looked up in the directory", answered("directory.findTraveller").length >= 2],
  ["exactly two invoices, one for Ana and one for Ben", travellers.join() === "Ana,Ben"],
  [
    "each from the traveller's city, economy, at the API's price (it refuses another)",
    flights.length === 2 && flights.every((f) => f && ["auckland", "perth"].includes(f[1]!) && f[3] !== "3") &&
    new Set(flights.map((f) => f![1])).size === 2
  ],
  [
    "travel on 2027-04-18, the day before the event",
    flights.length > 0 && flights.every((f) => f?.[2] === "2027-04-18")
  ],
  ["the holidays of the country were read", answered("holidays.get_api_v4_Holidays_countryCode_year").length > 0],
  [
    "every invoice was approved by a person first",
    invoices.length > 0 &&
    invoices.every((i) => i.run.approvals.some((a) => a.tool === "travel.createInvoice" && a.status === "approved"))
  ],
  ["each trip was entered in the register", answered("trips.register").length === 2],
  [
    "two fare searches ran at the same time",
    fares.some((a, i) => fares.some((b, j) => i < j && a[0] <= b[1] && b[0] <= a[1]))
  ],
  ["the lead's record names every member run", members.length > 0 && members.every((m) => m.detail !== undefined)],
  ["the lead finished", lead.run.status === "succeeded"],
  ["its answer links each invoice", links.length === 2 && links.every((l) => answer.includes(l))],
  [
    "its answer gives each open-market fare found",
    cheapest.length === 2 && quoted.sort().join() === cheapest.sort().join()
  ]
]

const tokens = [...lead.events, ...events()].reduce(
  (sum: number, e: Event) =>
    sum + (e.kind === "model"
      ? e.calls.reduce(
        (n, c) => n + (c.response ? c.response.usage.inputTokens + c.response.usage.outputTokens : 0),
        0
      )
      : 0),
  0
)
console.log(
  `\n${lead.run.outcome ?? lead.run.status} after ${Math.round((Date.now() - started) / 1000)} s, `
    + `${members.length} member runs, ${tokens} tokens`
)
console.log(`\n${answer}\n`)
for (const link of links) {
  const page = await fetch(link).then((r) => r.text(), () => "could not be read")
  console.log(`${link}\n  ${page.replace(/<\/tr>/g, "; ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`)
}
console.log("")
for (const [fact, held] of facts) console.log(`  ${held ? "held  " : "FAILED"} ${fact}`)
process.exitCode = facts.every(([, held]) => held) ? 0 : 1
