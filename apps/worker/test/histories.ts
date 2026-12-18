// Histories of real runs, kept so that a change to the workflow cannot strand the runs under way (replay.test.ts).
// `pnpm --filter @agent-platform/worker record-histories` runs the scenarios that call `keepHistory` and writes each
// run's history to fixtures/histories. Without RECORD_HISTORIES the call does nothing.
import type { Client } from "@temporalio/client"
import { historyToJSON } from "@temporalio/common/lib/proto-utils"
import { mkdir, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

export const historiesDir = fileURLToPath(new URL("./fixtures/histories/", import.meta.url))

export const keepHistory = async (client: Client, workflowId: string, name: string) => {
  if (!process.env.RECORD_HISTORIES) return
  const history = await client.workflow.getHandle(workflowId).fetchHistory()
  await mkdir(historiesDir, { recursive: true })
  await writeFile(
    `${historiesDir}${name}.history.json`,
    JSON.stringify({ workflowId, history: JSON.parse(historyToJSON(history)) }, null, 2) + "\n"
  )
}
