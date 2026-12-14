import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { type Call, runJob, signIn } from "./client"

// A demo as a test, against a running control API (dev sign-in) and generic worker: adds the integration as the tenant
// admin, admits the job's release as the manager, runs it as an operator and compares the answer with what the job's
// test expects. A step already done is left as it is. Needs what the demo needs: its API on the internet and its model.
//   pnpm --filter @agent-platform/worker demo-test [demo.json]

const DemoSchema = Schema.Struct({
  integration: Schema.Struct({
    id: Schema.NonEmptyString,
    documentUrl: Schema.NonEmptyString,
    baseUrl: Schema.NonEmptyString,
    operations: Schema.Array(
      Schema.Struct({ id: Schema.String, description: Schema.String, classification: Schema.String })
    )
  }),
  job: Schema.NonEmptyString
})

const file = process.argv[2] ?? new URL("../../../agents/examples/holidays/demo.json", import.meta.url)
const demo = Schema.decodeUnknownSync(DemoSchema)(JSON.parse(await readFile(file, "utf8")))

const until = async <T>(what: string, check: () => Promise<T | undefined>): Promise<T> => {
  let last = ""
  for (let second = 0; second < 90; second++) {
    try {
      const found = await check()
      if (found !== undefined) return found
    } catch (e) {
      last = `: ${(e as Error).message}`
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`gave up waiting for ${what}${last}`)
}

const addIntegration = async (admin: Call) => {
  const { documentUrl, ...integration } = demo.integration
  const { integrations } = await admin<{ integrations: Array<{ id: string }> }>("/api/integrations")
  if (integrations.some((i) => i.id === integration.id)) return console.log(`integration ${integration.id}: there`)
  const document = await (await fetch(documentUrl)).json()
  await admin("/api/integrations", { ...integration, document })
  console.log(`integration ${integration.id}: added`)
}

const jobOf = async (manager: Call) => {
  type Job = {
    id: string
    agentId: string
    release: string
    test?: { expect: Record<string, string | number | boolean> }
    admission: { status: string }
  }
  const found = (await manager<Job[]>("/api/jobs")).find((j) => j.id === demo.job)
  if (!found) throw new Error(`the control API has no job ${demo.job}: start it with JOBS_DIR`)
  return found
}

// A comma separated list may come back in any order.
const comparable = (value: unknown) => String(value).split(",").map((x) => x.trim()).sort().join(", ")

const admin = await until("the control API", () => signIn("carol"))
await addIntegration(admin)
const manager = await signIn("mia")
const { agentId, test } = await jobOf(manager)
if (!test) throw new Error(`job ${demo.job} has no test: give it one (test.expect)`)
await until(`the worker to register ${agentId} (is it running?)`, async () => {
  const agents = await admin<Array<{ id: string }>>("/api/agents")
  return agents.some((a) => a.id === agentId) || undefined
})
if ((await jobOf(manager)).admission.status !== "admitted") {
  // Refused while the worker has not yet picked up what was just added, so tried until it is.
  await until(`job ${demo.job} to be admitted`, async () => {
    const { release } = await jobOf(manager)
    await manager(`/api/jobs/${demo.job}/admit`, { release, view: ["operator"], edit: [], run: ["operator"] })
    console.log(`job ${demo.job}: release ${release} admitted`)
    return true
  })
}
const result = await runJob(await signIn("bob"), demo.job, 300)
const wrong = Object.entries(test.expect).filter(([field, expected]) =>
  comparable(result.output?.[field]) !== comparable(expected)
)
if (result.status === "succeeded" && wrong.length === 0) {
  console.log("\nPASS")
} else {
  for (const [field, expected] of wrong) console.log(`expected ${field}: ${expected}`)
  console.log("\nFAIL")
  process.exitCode = 1
}
