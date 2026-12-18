import type { Skill } from "@agent-platform/arc-llm"
import { loadSkills } from "@agent-platform/arc-llm/skills"
import { Effect } from "effect"
import { Unavailable } from "../domain/errors"

// The skills in git (skills/<id>/SKILL.md), as the API needs them: which a tenant may give an agent (scopes.json
// `skills`), and the version a release that reads one is held to.

/** What the API knows of the skills. Tests supply their own. */
export interface SkillCatalog {
  list(): readonly Skill[]
}

export const noSkills: SkillCatalog = { list: () => [] }

/** Reads the folder once, at startup: a bad skill stops the API, as a bad data source does. */
export const loadSkillCatalog = (root: string) =>
  loadSkills(root).pipe(
    Effect.map((skills) => ({ list: () => skills }) satisfies SkillCatalog),
    Effect.mapError((e) => new Unavailable({ cause: e.message }))
  )
