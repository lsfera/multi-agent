import { staticSecrets } from "@agent-platform/arc-config"
import { type Command, loadEntry } from "@agent-platform/arc-mcp"
import { testCatalogRoot } from "@agent-platform/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { type DaemonOptions, tick } from "../src/daemon"

const setup = (grant: Record<string, unknown>, binding: unknown = { secret: "kb-reader" }) => {
  const reports: Array<Record<string, unknown>> = []
  const commands: Command[] = []
  const options: DaemonOptions = {
    apiUrl: "http://api",
    token: "t",
    root: testCatalogRoot,
    secrets: staticSecrets({ "kb-reader": ["pw"] }),
    network: "net",
    database: { container: "db", user: "platform" },
    docker: (c) => Effect.sync(() => (commands.push(c), "")),
    fetch: async (url, init) => {
      const path = String(url).replace("http://api/installer", "")
      if (path === "/grants") return Response.json([grant])
      if (path === "/bindings/resolve") return Response.json(binding)
      reports.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
  }
  return { reports, commands, run: () => Effect.runPromise(tick(options)) }
}

const base = {
  tenant: "acme",
  serverId: "fake-kb",
  desired: "installed",
  revision: 3,
  phase: "pending",
  steps: []
}

describe("the installer daemon", () => {
  it("installs nothing when its catalog is not what was granted", async () => {
    const d = setup({ ...base, entryHash: "sha256:something-else" })
    await d.run()
    expect(d.commands).toEqual([])
    expect(d.reports.at(-1)).toMatchObject({ phase: "failed", revision: 3, detail: expect.stringMatching(/differs/) })
  })

  it("fails the grant when no secret is bound", async () => {
    const { hash } = await Effect.runPromise(loadEntry(testCatalogRoot, "fake-kb"))
    const d = setup({ ...base, entryHash: hash }, {})
    await d.run()
    expect(d.commands).toEqual([])
    expect(d.reports.at(-1)).toMatchObject({ phase: "failed" })
    expect(String(d.reports.at(-1)!.detail)).toMatch(/no secret is bound/)
  })

  it("removes what is to be removed and says so", async () => {
    const d = setup({ ...base, entryHash: "x", desired: "removed" })
    await d.run()
    expect(d.reports).toMatchObject([{ phase: "removed", revision: 3 }])
  })

  it("leaves a failed grant alone until the administrator grants again", async () => {
    const d = setup({ ...base, entryHash: "x", phase: "failed" })
    await d.run()
    expect(d.reports).toEqual([])
  })
})
