// Effect-free: the workflow imports this file, so it must stay plain TypeScript.
import type { AgentDeclaration, RunInput } from "./types"

// Which version of an agent a run is to be carried out with. The workers of a tenant may hold different ones for a
// while: in a rolling update, and for some seconds after an agent is changed in the console.

type Versions = Pick<NonNullable<RunInput["release"]>, "agent" | "integrations">

/** Is this exactly what is named: the agent's spec and every version its tools come from? */
export function serves(
  agent: { specHash?: string | undefined; integrations?: Readonly<Record<string, string>> | undefined },
  named: Versions
): boolean {
  const wanted = Object.entries(named.integrations ?? {})
  const found = agent.integrations ?? {}
  return named.agent === agent.specHash && wanted.length === Object.keys(found).length &&
    wanted.every(([id, version]) => found[id] === version)
}

/** Is the team, member for member, the one the release names? An agent with no team has one with no members. */
export function servesTeam(
  agent: AgentDeclaration,
  wanted: NonNullable<RunInput["release"]>["team"] = {}
): boolean {
  const ids = agent.team ?? []
  return ids.length === Object.keys(wanted).length && ids.every((id) => {
    const member = agent.members?.[id]
    const named = wanted[id]
    return member !== undefined && named !== undefined &&
      serves({ specHash: member.agent, integrations: member.integrations }, named)
  })
}

/** Is this the agent the run was started for: what a manager admitted, what the builder saw, what its lead holds it to? */
export const isExpected = (
  agent: AgentDeclaration,
  { parent, release, trial }: Pick<RunInput, "release" | "trial" | "parent">
): boolean =>
  (!release || (serves(agent, release) && servesTeam(agent, release.team))) &&
  (!trial?.agent || trial.agent === agent.specHash) &&
  (!parent?.expect || serves(agent, parent.expect))
