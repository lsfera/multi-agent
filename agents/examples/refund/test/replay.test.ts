// Runs under way when the workflow changes must still replay. Each fixture is the history of a real run, recorded with
// the workflow as it was then; replaying it with today's code fails with a DeterminismViolationError on any change to
// the commands the workflow sends. A change that should break one goes behind `patched()`, and its fixture stays.
//   approved-refund: recorded before trials (main at f62d361), a refund approved by signal and made.
// Needs no Temporal server.
import { workflowsPath } from "@agent-platform/arc-runtime"
import { Worker } from "@temporalio/worker"
import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

const fixture = async (name: string) =>
  JSON.parse(await readFile(new URL(`./fixtures/${name}.history.json`, import.meta.url), "utf8")) as {
    workflowId: string
    history: unknown
  }

describe("histories recorded with an earlier workflow", () => {
  it("replay with today's: an approved refund from before trials", async () => {
    const { workflowId, history } = await fixture("approved-refund")
    await expect(Worker.runReplayHistory({ workflowsPath, replayName: "approved-refund" }, history, workflowId))
      .resolves
      .toBeUndefined()
  }, 60_000)
})
