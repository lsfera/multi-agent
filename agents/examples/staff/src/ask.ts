import { Client, Connection } from "@temporalio/client"
import { randomUUID } from "node:crypto"
import { parseArgs } from "node:util"

// Development only: starts a run with your own question and prints the answer, because the console shows neither. It
// talks to Temporal directly, so the control API's authorization of who may start a run does NOT apply.
//   pnpm --filter @agent-platform/staff-example ask "What did Ada Rossi order?" [--job staff-refund-review]
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { job: { type: "string" }, tenant: { type: "string", default: process.env.TENANT ?? "acme" } }
})
const question = positionals.join(" ").trim()
if (!question) {
  console.error("usage: ask <question> [--job <job-id>] [--tenant <tenant>]")
  process.exit(1)
}

const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" })
const runId = `ask-${randomUUID()}`
const handle = await new Client({ connection }).workflow.start("agentRun", {
  taskQueue: process.env.TASK_QUEUE ?? "agent-runs",
  workflowId: runId,
  workflowExecutionTimeout: "3 minutes",
  args: [{
    agentId: "staff-assistant",
    tenant: values.tenant,
    requester: "dev:ask",
    input: { question },
    ...(values.job ? { jobId: values.job } : {})
  }]
})
console.log(`run ${runId}`)
try {
  const result = await handle.result() as { status: string; output?: { answer?: string } }
  console.log(result.output?.answer ?? `no answer: ${result.status}`)
} catch {
  console.error("the run did not finish: is the staff worker running?")
  process.exitCode = 1
} finally {
  await connection.close()
}
