// Histories of real runs, kept so that a change to the workflow cannot strand the runs under way (replay.test.ts).
// `pnpm --filter @agent-platform/worker record-histories` runs the scenarios that call `keepHistory` and writes each
// run's history to fixtures/histories. Without RECORD_HISTORIES=on it does nothing, and a fixture that exists is kept:
// an old history is what shows a change made without `patched()`, so only RECORD_HISTORIES=replace overwrites one.
import type { Client } from "@temporalio/client"
import { historyToJSON } from "@temporalio/common/lib/proto-utils"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

export const historiesDir = fileURLToPath(new URL("./fixtures/histories/", import.meta.url))

export const keepHistory = async (client: Client, workflowId: string, name: string) => {
  const mode = process.env.RECORD_HISTORIES
  if (mode !== "on" && mode !== "replace") return
  if (mode === "on" && existsSync(`${historiesDir}${name}.history.json`)) return
  const history = await client.workflow.getHandle(workflowId).fetchHistory()
  await mkdir(historiesDir, { recursive: true })
  await writeFile(
    `${historiesDir}${name}.history.json`,
    JSON.stringify({ workflowId, history: JSON.parse(historyToJSON(history)) }, null, 2) + "\n"
  )
}
