import type { JobView, Run } from "@agent-platform/contracts"
import type { PageId } from "../nav"

/** What the platform holds that tells how far a tenant administrator has come in building an agent. */
export interface BuildFacts {
  readonly tools: number
  /** Agents made in the console. */
  readonly agents: ReadonlyArray<string>
  readonly runs: ReadonlyArray<Run>
  readonly keptTests: number
  readonly jobs: ReadonlyArray<JobView>
}

export interface BuildStep {
  readonly id: string
  readonly title: string
  readonly how: string
  readonly done: boolean
  /** What makes it done, in a few words. */
  readonly status: string
  readonly links: ReadonlyArray<{ readonly page: PageId; readonly label: string }>
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The way from no tools to an agent that runs for others, each step checked from the facts. */
export function buildSteps(f: BuildFacts): BuildStep[] {
  const mine = new Set(f.agents)
  const trials = f.runs.filter((r) => r.trial === true && r.summary.test === undefined && mine.has(r.agentId))
  const jobs = f.jobs.filter((j) => j.origin === "console" && mine.has(j.agentId))
  const admitted = jobs.filter((j) => j.admission.status === "admitted")
  const runs = f.runs.filter((r) => r.trial !== true && admitted.some((j) => j.agentId === r.agentId))
  return [
    {
      id: "tools",
      title: "Give agents tools",
      how: "Describe an API with its OpenAPI document, or install a server from the catalog. A database the tenant may "
        + "use offers its queries as tools too. Or install a pack, which brings an agent with all it needs.",
      done: f.tools > 0,
      status: count(f.tools, "tool", "tools"),
      links: [
        { page: "Apis", label: "Add an API" },
        { page: "Catalog", label: "Open the catalog" },
        { page: "Packs", label: "Install a pack" }
      ]
    },
    {
      id: "agent",
      title: "Make an agent",
      how: "Write its instructions, choose its tools and say what it must answer.",
      done: mine.size > 0,
      status: count(mine.size, "agent", "agents"),
      links: [{ page: "Agents", label: "Make an agent" }]
    },
    {
      id: "try",
      title: "Try it",
      how: "Start a trial from the agent: it reads for real and stops before its first change, showing what it "
        + "would have sent.",
      done: trials.length > 0,
      status: count(trials.length, "trial", "trials"),
      links: [{ page: "Agents", label: "Try an agent" }]
    },
    {
      id: "test",
      title: "Keep a run as a test",
      how: "On a trial's page, keep it as a test. A test replays what the tools answered with a live model, so the "
        + "next change to the agent is checked before anyone admits it.",
      done: f.keptTests > 0,
      status: count(f.keptTests, "test", "tests"),
      links: [{ page: "Runs", label: "Open a run" }]
    },
    {
      id: "job",
      title: "Make a job for it",
      how:
        "A job says how the agent starts (by hand, in a chat, on a schedule or from a webhook) and what it is given.",
      done: jobs.length > 0,
      status: count(jobs.length, "job", "jobs"),
      links: [{ page: "Jobs", label: "Make a job" }]
    },
    {
      id: "admit",
      title: "Have a manager admit the job",
      how: "A manager admits the job's release and says which roles may view, edit and run it. Until then it runs "
        + "for nobody.",
      done: admitted.length > 0,
      status: count(admitted.length, "job admitted", "jobs admitted"),
      links: [{ page: "Jobs", label: "Open Jobs" }]
    },
    {
      id: "run",
      title: "Run it for real",
      how: "Whoever the manager let run it starts it from Jobs or Chat; a schedule or a webhook starts it by itself.",
      done: runs.length > 0,
      status: count(runs.length, "run", "runs"),
      links: [{ page: "Jobs", label: "Open Jobs" }, { page: "Chat", label: "Open Chat" }]
    }
  ]
}

/** Jobs a manager has to look at: changed since they were admitted first, then never admitted. */
export const needsManager = (jobs: ReadonlyArray<JobView>): JobView[] =>
  jobs
    .filter((j) => j.admission.status !== "admitted")
    .sort((a, b) => Number(b.admission.status === "stale") - Number(a.admission.status === "stale"))
