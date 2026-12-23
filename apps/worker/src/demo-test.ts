import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { type Call, signIn } from "./client"
import { setUpIntegration } from "./demo-integration"
import { setUpPack } from "./demo-pack"

// A demo as a test, against a running control API (dev sign-in) and generic worker: installs the agent pack or adds the
// integration as the tenant admin, then as the manager tests the job's release on the platform (a trial run, compared
// there with what the job's test expects) and admits it if it passed. A step already done is left as it is; a saved
// integration that lacks what the demo wants, or says it differently (an earlier version, or another demo's with the
// same id), is replaced. A job that holds a conversation is only set up and admitted: a person has it, in the console's
// Chat. Needs what the demo needs: its API and its model.   pnpm --filter @agent-platform/worker demo-test [demo.json]

const IntegrationSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  /** Where the OpenAPI document is: on the web, or a file beside this one. */
  documentUrl: Schema.optional(Schema.NonEmptyString),
  documentFile: Schema.optional(Schema.NonEmptyString),
  baseUrl: Schema.NonEmptyString,
  /** As the console sends them; the control API checks them. */
  operations: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  subscription: Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
})
type Integration = typeof IntegrationSchema.Type

/** One integration, or several (an API of the demo's own and a real one, say). */
const DemoSchema = Schema.Struct({
  integration: Schema.optional(IntegrationSchema),
  integrations: Schema.optional(Schema.Array(IntegrationSchema)),
  /** An agent pack to install (packs/), with the settings it needs. Its jobs are admitted as those of alsoAdmit are. */
  pack: Schema.optional(Schema.Struct({
    id: Schema.NonEmptyString,
    settings: Schema.Record(Schema.String, Schema.Unknown)
  })),
  /** Catalog servers to grant the tenant, with every tool of each. */
  grants: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The job to test and admit; a demo of several jobs may name them all in alsoAdmit instead. */
  job: Schema.optional(Schema.NonEmptyString),
  /** Jobs admitted once their agent is served, with no test run: those started by something else, say. */
  alsoAdmit: Schema.optional(Schema.Array(Schema.NonEmptyString))
})

const file = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]))
  : new URL("../../../agents/examples/holidays/demo.json", import.meta.url)
const demo = Schema.decodeUnknownSync(DemoSchema)(JSON.parse(await readFile(file, "utf8")))

// A file that asks for neither is a mistake (a misspelt key, say), not a demo that passed.
if (demo.job === undefined && !demo.alsoAdmit?.length && !demo.pack) throw new Error("the demo names no job")

const integrations: readonly Integration[] = [
  ...(demo.integration ? [demo.integration] : []),
  ...(demo.integrations ?? [])
]

const documentOf = async ({ documentFile, documentUrl }: Integration): Promise<unknown> => {
  if (documentFile) return JSON.parse(await readFile(new URL(documentFile, file), "utf8"))
  if (documentUrl) return (await fetch(documentUrl)).json()
  throw new Error("the demo names no OpenAPI document")
}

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

const jobOf = async (manager: Call, id: string) => {
  type Job = {
    id: string
    agentId: string
    release: string
    chat?: boolean
    test?: { expect: Record<string, string | number | boolean> }
    admission: { status: string }
    releaseTest?: { runId: string; result: string; problems?: string[] }
  }
  const found = (await manager<Job[]>("/api/jobs")).find((j) => j.id === id)
  if (!found) throw new Error(`the control API has no job ${id}: start it with JOBS_DIR`)
  return found
}

const admit = async (manager: Call, id: string) => {
  if ((await jobOf(manager, id)).admission.status === "admitted") return console.log(`job ${id}: admitted`)
  // Refused while the worker has not yet picked up what was just added, so tried until it is.
  await until(`job ${id} to be admitted`, async () => {
    const { release } = await jobOf(manager, id)
    await manager(`/api/jobs/${id}/admit`, {
      release,
      view: ["operator", "approver"],
      edit: [],
      run: ["operator"]
    })
    console.log(`job ${id}: release ${release} admitted`)
    return true
  })
}

/** Tests the job's release on the platform and waits for the result, which the manager also sees in the console. */
const testRelease = async (manager: Call, id: string) => {
  // Refused while the worker has not yet picked up what was just added, so tried until it is.
  const { runId } = await until(
    `job ${id}'s release to be tested`,
    () => manager<{ runId: string }>(`/api/jobs/${id}/test`, undefined, "POST")
  )
  console.log(`job ${id}: testing in run ${runId}`)
  return until(`the test of job ${id} (is the worker running?)`, async () => {
    const { releaseTest } = await jobOf(manager, id)
    return releaseTest?.runId === runId && releaseTest.result !== "running" ? releaseTest : undefined
  })
}

const grant = async (admin: Call, id: string) => {
  type Plugin = { id: string; hash: string; tools: Array<{ name: string }>; stale: boolean; grant?: unknown }
  const found = (await admin<Plugin[]>("/api/plugins")).find((p) => p.id === id)
  if (!found) throw new Error(`the control API has no catalog server ${id}: start it with CATALOG_DIR`)
  if (found.grant && !found.stale) return console.log(`server ${id}: granted`)
  await admin(`/api/plugins/${id}/grant`, {
    entryHash: found.hash,
    tools: found.tools.map((t) => t.name),
    reason: "the demo uses it"
  })
  console.log(`server ${id}: granted`)
}

const admin = await until("the control API", () => signIn("carol"))
for (const { documentUrl, documentFile, ...integration } of integrations) {
  const document = await documentOf({ ...integration, documentUrl, documentFile })
  console.log(`integration ${integration.id}: ${await setUpIntegration(admin, { ...integration, document })}`)
}
for (const id of demo.grants ?? []) await grant(admin, id)
const pack = demo.pack && await setUpPack(admin, demo.pack)
if (demo.pack && pack) console.log(`pack ${demo.pack.id}: ${pack.said}`)
const manager = await signIn("mia")
const served = (agentId: string) =>
  until(`the worker to register ${agentId} (is it running?)`, async () => {
    const agents = await admin<Array<{ id: string }>>("/api/agents")
    return agents.some((a) => a.id === agentId) || undefined
  })
for (const id of [...(pack?.jobs ?? []), ...(demo.alsoAdmit ?? [])]) {
  await served((await jobOf(manager, id)).agentId)
  await admit(manager, id)
}
const testedThenAdmitted = async (id: string) => {
  await served((await jobOf(manager, id)).agentId)
  const { chat, test } = await jobOf(manager, id)
  if (chat) {
    await admit(manager, id)
    return console.log("\nREADY: open the console, sign in as Dave and open Chat.")
  }
  if (!test) throw new Error(`job ${id} has no test: give it one (test.expect)`)
  const { result, problems = [] } = await testRelease(manager, id)
  for (const problem of problems) console.log(`  ${problem}`)
  if (result === "pass") {
    await admit(manager, id)
    console.log("\nPASS")
  } else {
    console.log(`\nFAIL (${result}): the release is not admitted`)
    process.exitCode = 1
  }
}
if (demo.job !== undefined) await testedThenAdmitted(demo.job)
