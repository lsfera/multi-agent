import type { Skill } from "@agent-platform/arc-llm"
import { loadSkills, loadTenantSkills } from "@agent-platform/arc-llm/skills"
import { Effect } from "effect"
import { Unavailable } from "../domain/errors"

// The skills in git, as the API needs them: which a tenant may give an agent, and the version a release that reads one is
// held to. Those in skills/ are for the tenants listed for them (scopes.json `skills`); those in tenants/<tenant>/skills
// are that tenant's, and nobody else's.

/** What the API knows of the skills. Tests supply their own. */
export interface SkillCatalog {
  /** The common ones: a tenant has those it is listed for. */
  list(): readonly Skill[]
  /** The tenant's own: it has them all. */
  ownOf(tenant: string): readonly Skill[]
}

export const noSkills: SkillCatalog = { list: () => [], ownOf: () => [] }

/** Reads the folders once, at startup: a bad skill stops the API, as a bad data source does. */
export const loadSkillCatalog = (
  root: string,
  own?: { readonly folder: string; readonly tenants: readonly string[] }
) =>
  Effect.gen(function*() {
    const common = yield* loadSkills(root)
    const byTenant = new Map<string, readonly Skill[]>()
    for (const tenant of own?.tenants ?? []) {
      byTenant.set(tenant, yield* loadTenantSkills(own!.folder, tenant, common))
    }
    return { list: () => common, ownOf: (tenant) => byTenant.get(tenant) ?? [] } satisfies SkillCatalog
  }).pipe(Effect.mapError((e) => new Unavailable({ cause: e.message })))
