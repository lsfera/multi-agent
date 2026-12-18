// Runs under way when the workflow changes must still replay. Each fixture in fixtures/histories is the history of a
// real run, recorded by `pnpm --filter @agent-platform/worker record-histories` with the workflow as it was then;
// replaying it with today's code fails with a DeterminismViolationError on any change to the commands the workflow
// sends. A change that should break one goes behind `patched()`, and its fixture stays. Record again only for a
// scenario that is new, never to make a failing replay pass. Needs no Temporal server.
import { workflowsPath } from "@agent-platform/arc-runtime"
import { Worker } from "@temporalio/worker"
import { readdir, readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { historiesDir } from "./histories"

const names = (await readdir(historiesDir)).filter((f) => f.endsWith(".history.json")).sort()

describe("histories recorded with an earlier workflow", () => {
  it("has the scenarios the workflow's branches need", () => {
    expect(names.map((n) => n.replace(".history.json", ""))).toEqual(expect.arrayContaining(EXPECTED))
  })

  for (const file of names) {
    it(`replay with today's: ${file.replace(".history.json", "")}`, async () => {
      const { workflowId, history } = JSON.parse(await readFile(`${historiesDir}${file}`, "utf8")) as {
        workflowId: string
        history: unknown
      }
      await expect(Worker.runReplayHistory({ workflowsPath, replayName: file }, history as never, workflowId))
        .resolves.toBeUndefined()
    }, 60_000)
  }
})

/** Each is one branch of the workflow; removing a fixture removes the protection, so this list says so. */
const EXPECTED = [
  "chat-asks-and-is-answered",
  "peer-approved-by-b",
  "peer-stopped-with-its-caller",
  "peer-gives-up-after-its-time",
  "team-approved",
  "team-one-rejected",
  "team-stopped",
  "team-trial-stops-at-a-write"
]
