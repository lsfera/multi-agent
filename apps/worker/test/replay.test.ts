// Runs under way when the workflow changes must still replay. Each fixture in fixtures/histories is the history of a
// real run, recorded by `pnpm --filter @agent-platform/worker record-histories` with the workflow as it was then;
// replaying it with today's code fails with a DeterminismViolationError on any change to the commands the workflow
// sends. A change that should break one goes behind `patched()`, and its fixture stays. Record again only for a
// scenario that is new, never to make a failing replay pass. Needs no Temporal server.
import { workflowsPath } from "@agent-platform/arc-runtime"
import { bundleWorkflowCode, Worker, type WorkflowBundle } from "@temporalio/worker"
import { readdir, readFile } from "node:fs/promises"
import { beforeAll, describe, expect, it } from "vitest"
import { historiesDir } from "./histories"

const names = (await readdir(historiesDir)).filter((f) => f.endsWith(".history.json")).sort()

// Bundled once for all of them.
let workflowBundle: WorkflowBundle
beforeAll(async () => {
  workflowBundle = await bundleWorkflowCode({ workflowsPath })
}, 120_000)

describe("histories recorded with an earlier workflow", () => {
  it("has exactly the scenarios listed below (the refund one is replayed in agents/examples/refund)", () => {
    expect(names.map((n) => n.replace(".history.json", ""))).toEqual([...EXPECTED].sort())
  })

  for (const file of names) {
    it(`replay with today's: ${file.replace(".history.json", "")}`, async () => {
      const { workflowId, history } = JSON.parse(await readFile(`${historiesDir}${file}`, "utf8")) as {
        workflowId: string
        history: unknown
      }
      await expect(Worker.runReplayHistory({ workflowBundle, replayName: file }, history as never, workflowId))
        .resolves.toBeUndefined()
    }, 60_000)
  }
})

/** Each is one branch of the workflow (a lead, a member, a chat, a peer call); removing a fixture removes the protection, so this list says so. Not covered: the approval timing out. */
const EXPECTED = [
  "chat-asks-and-is-answered",
  "handed-to-another-machine",
  "member-approved-twice",
  "member-rejected",
  "member-stopped-while-waiting",
  "peer-approved-by-b",
  "peer-asks-for-input",
  // A worker of after "peer-asks-stop" read the question, the workflow of before it went on: the peer was not told to
  // stop. Not recordable again.
  "earlier-peer-asked-for-input",
  "peer-stopped-with-its-caller",
  // The same scenario under the workflow of before "peer-stopped-recorded", which kept no record of the peer's task. Not
  // recordable again.
  "earlier-peer-stopped-with-its-caller",
  "peer-gives-up-after-its-time",
  "stopped-while-thinking",
  "stopped-while-waiting-for-its-turn",
  // The same scenario under the workflow of before "stop-before-acting", which still made the call. Not recordable again.
  "earlier-stopped-while-thinking",
  // Parked at once at a step that found another version, as before "other-version". Not recordable again either.
  "earlier-parked-at-another-version",
  "team-approved",
  "team-one-rejected",
  "team-stopped",
  "team-trial-stops-at-a-write",
  "waited-for-its-turn",
  "waited-for-its-version"
]
