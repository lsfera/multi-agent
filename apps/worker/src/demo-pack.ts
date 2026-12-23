import type { PackPlan, PacksView } from "@agent-platform/control-api"
import type { Call } from "./client"

// The agent pack a demo wants, as the console's Packs page would do it: previewed, then installed exactly as previewed.

export interface WantedPack {
  readonly id: string
  /** What the demo needs of it. Anything else a tenant admin chose since is left as it is. */
  readonly settings: Readonly<Record<string, unknown>>
}

/** Installs it, or upgrades one of an earlier version, and gives its jobs. Fails with all that stands in the way. */
export const setUpPack = async (admin: Call, { id, settings: needed }: WantedPack) => {
  const { installed, packs } = await admin<PacksView>("/api/packs")
  const pack = packs.find((p) => p.id === id)
  if (!pack) throw new Error(`the control API has no pack ${id}: start it with PACKS_DIR`)
  const has = installed.find((i) => i.packId === id)
  const jobsOf = (parts: PackPlan["parts"] | PacksView["installed"][number]["parts"]) =>
    parts.flatMap((p) => p.kind === "job" ? [p.id] : [])
  if (has?.hash === pack.hash && Object.keys(needed).every((k) => Object.hasOwn(has.settings, k))) {
    return { jobs: jobsOf(has.parts), said: "there" }
  }
  const settings = { ...needed, ...has?.settings }
  const plan = await admin<PackPlan>(`/api/packs/${id}/plan`, { settings, over: has?.installedAt ?? null })
  if (plan.blockers.length > 0) {
    const solved = (b: PackPlan["blockers"][number]) => b.scopes ? `; in config/scopes.json: ${b.scopes}` : ""
    throw new Error([
      `pack ${id} cannot be installed yet:`,
      ...plan.blockers.map((b) => `  - ${b.parts.map((p) => `${p.kind} ${p.id}: `).join("")}${b.reason}${solved(b)}`)
    ].join("\n"))
  }
  await admin(`/api/packs/${id}/install`, { settings, plan: plan.hash })
  return {
    jobs: jobsOf(plan.parts.filter((p) => p.change !== "remove")),
    said: has ? `upgraded from version ${has.version} to ${pack.version}` : `version ${pack.version} installed`
  }
}
