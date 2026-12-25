import type { HostServer } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { tenantId } from "../src/domain/ids"
import { asInstalled, AWAY_MS, isGone, type ToolHost, whereItIs } from "../src/domain/installs"
import type { Grant } from "../src/domain/types"

const acme = tenantId("acme")
const grant: Grant = {
  tenant: acme,
  serverId: "kb",
  entryHash: "sha256:a",
  tools: ["kb.search"],
  reason: "r",
  grantedBy: "carol",
  grantedAt: "2026-12-25T00:00:00.000Z",
  desired: "installed",
  revision: 2,
  phase: "pending",
  steps: [],
  updatedAt: "2026-12-25T00:00:00.000Z"
}
const url = "http://mcp-kb-acme:8000/mcp"
const ready: HostServer = { revision: 2, phase: "ready", steps: ["started"], url, healthy: true }
const failed: HostServer = { revision: 2, phase: "failed", steps: [], detail: "image: no such image" }
const on = (host: string, kb?: HostServer, unheardMs = 0, tenant = acme): ToolHost => ({
  tenant,
  host,
  unheardMs,
  servers: kb ? { kb } : { other: ready }
})
const phase = (...hosts: ToolHost[]) => asInstalled(grant, hosts).phase

describe("how a grant stands across the machines", () => {
  it("is as it was given until a machine says something, and only the tenant's own count", () => {
    expect(asInstalled(grant, [])).toEqual(grant)
    expect(asInstalled(grant, [on("a", ready, 0, tenantId("globex"))])).toEqual(grant)
  })

  it("is ready with one machine that has it, whatever the others say", () => {
    expect(phase(on("a", failed), on("b", ready))).toBe("ready")
    expect(asInstalled(grant, [on("a", failed), on("b", ready)])).toMatchObject({
      url,
      healthy: true,
      hosts: [{ host: "a", phase: "failed", detail: failed.detail }, { host: "b", phase: "ready" }]
    })
    expect(asInstalled(grant, [on("a", failed), on("b", ready)]).detail).toBeUndefined()
  })

  it("is on its way while any machine is at it, and failed when all that tried have", () => {
    expect(phase(on("a", failed), on("b", { revision: 2, phase: "installing", steps: [] }))).toBe("installing")
    expect(asInstalled(grant, [on("a", failed), on("b", failed)])).toMatchObject({
      phase: "failed",
      detail: failed.detail
    })
    expect(phase(on("a"), on("b"))).toBe("pending")
  })

  it("answers when one of those that are up does", () => {
    const silent = { ...ready, healthy: false }
    expect(asInstalled(grant, [on("a", silent), on("b", ready)]).healthy).toBe(true)
    expect(asInstalled(grant, [on("a", silent)])).toMatchObject({ phase: "ready", healthy: false })
  })

  it("does not take what was done about an earlier decision for this one", () => {
    expect(asInstalled(grant, [on("a", { ...ready, revision: 1 })])).toMatchObject({
      phase: "pending",
      hosts: [{ host: "a", phase: "pending" }]
    })
  })

  it("leaves out a machine that is away, unless all are", () => {
    const away = AWAY_MS + 1
    expect(phase(on("a", ready, away), on("b", failed))).toBe("failed")
    expect(asInstalled(grant, [on("a", ready, away), on("b", failed)]).hosts).toMatchObject([
      { host: "a", away: true },
      { host: "b" }
    ])
    expect(phase(on("a", ready, away), on("b", failed, away))).toBe("ready")
  })

  it("never touches a hosted server's grant: no machine has it", () => {
    const hosted: Grant = { ...grant, hosted: true, phase: "ready", url: "https://kb.example/mcp" }
    expect(asInstalled(hosted, [on("a", failed)])).toEqual(hosted)
  })

  it("is removed when no machine has it any more, and says what is in the way", () => {
    const removed: Grant = { ...grant, desired: "removed", revision: 3 }
    expect(isGone(removed, [on("a", ready)])).toBe(false)
    expect(isGone(removed, [on("a")])).toBe(true)
    expect(isGone(grant, [on("a")])).toBe(false)
    expect(asInstalled(removed, [on("a", ready)])).toMatchObject({ phase: "pending", steps: [] })
    expect(asInstalled(removed, [on("a", { ...failed, revision: 3 })])).toMatchObject({
      phase: "failed",
      detail: failed.detail
    })
  })
})

describe("where a worker finds a server", () => {
  const seen = (...hosts: ToolHost[]) => whereItIs(asInstalled(grant, hosts), "a")

  it("is here, elsewhere or both, and only where it answers", () => {
    const own = "http://own/mcp"
    expect(seen(on("a", { ...ready, url: own }), on("b", ready))).toEqual({ here: true, elsewhere: true, url: own })
    expect(seen(on("a", { ...ready, healthy: false }), on("b", ready))).toEqual({ here: false, elsewhere: true, url })
    expect(seen(on("a", ready), on("b", failed))).toEqual({ here: true, elsewhere: false, url })
    expect(seen(on("a", failed), on("b", ready, AWAY_MS + 1))).toEqual({ here: false, elsewhere: false })
    expect(seen()).toEqual({ here: false, elsewhere: false })
  })
})
