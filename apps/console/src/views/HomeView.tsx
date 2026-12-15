import type { User } from "@agent-platform/control-api/types"
import { useCallback } from "react"
import { api } from "../api"
import { formatRoute } from "../route"
import { Loading, RunLink, When } from "../ui"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"
import { type BuildFacts, buildSteps, needsManager } from "./home"

const none = () => Promise.resolve([])

/**
 * Where a builder starts: what is waiting for them, and for a tenant administrator the way from no tools to an agent
 * that runs for others, with the next step marked.
 */
export function HomeView({ user }: { user: User }) {
  const admin = user.roles.includes("tenant_admin")
  const manager = user.roles.includes("manager")
  const definitions = usePoll(api.definitions, ["agents", "integrations"])
  const jobs = usePoll(api.jobs, ["jobs", "agents", "integrations"])
  // Managers do not read runs; only a tenant administrator's page needs them.
  const runs = usePoll(admin ? api.runs : none, ["runs"])
  const agentIds = (definitions.data?.agents ?? []).map((a) => a.id).join(",")
  // One agent's tests that cannot be read (it was just deleted, say) count as none rather than hiding the page.
  const loadTests = useCallback(
    () =>
      Promise.all(
        agentIds === "" ? [] : agentIds.split(",").map((id) => api.agentTests(id).then((v) => v.tests.length, () => 0))
      ),
    [agentIds]
  )
  const tests = usePoll(admin ? loadTests : none, ["agents", "runs"])
  const error = definitions.error ?? jobs.error ?? runs.error ?? tests.error
  if (!definitions.data || !jobs.data || !runs.data || !tests.data) {
    return (
      <section>
        <h2>Start</h2>
        {error ? <p className="error">{error}</p> : <Loading />}
      </section>
    )
  }
  const facts: BuildFacts = {
    tools: definitions.data.tools.length,
    agents: definitions.data.agents.map((a) => a.id),
    runs: runs.data,
    keptTests: tests.data.reduce((n: number, t) => n + t, 0),
    jobs: jobs.data
  }
  const waiting = manager ? needsManager(jobs.data) : []
  const recent = [...runs.data].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, 5)
  return (
    <section>
      <h2>Start</h2>
      {error && <p className="error">{error}</p>}
      {manager && (
        <div className="card" aria-label="waiting for a manager">
          <h3>Waiting for a manager</h3>
          {waiting.length === 0
            ? <p className="muted">No job waits for you: every job is admitted at its current release.</p>
            : (
              <ul className="plain">
                {waiting.map((j) => (
                  <li key={j.id}>
                    <strong>{j.name}</strong> <span className="muted">{j.id}</span> · {j.admission.status === "stale"
                      ? "changed since it was admitted: admit it again to put it back in the catalog"
                      : "not admitted yet"}
                    {j.releaseTest && (
                      <>
                        {" "}· test of this release <Badge text={j.releaseTest.result} />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          {waiting.length > 0 && (
            <p>
              <a href={formatRoute({ view: "jobs" })}>Review them under Jobs</a>
            </p>
          )}
        </div>
      )}
      {admin && <Checklist facts={facts} />}
      {admin && (
        <>
          <h3>Latest runs</h3>
          {recent.length === 0
            ? <p className="muted">No runs yet. A trial of an agent is the first.</p>
            : (
              <table>
                <tbody>
                  {recent.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <RunLink id={r.id} />{" "}
                        {r.trial && <Badge text={r.summary.test === undefined ? "trial" : "test"} />}
                      </td>
                      <td>{r.agentId}</td>
                      <td>
                        <Badge text={r.status} />
                      </td>
                      <td>
                        <When iso={r.startedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
        </>
      )}
    </section>
  )
}

function Checklist({ facts }: { facts: BuildFacts }) {
  const steps = buildSteps(facts)
  const next = steps.find((s) => !s.done)
  return (
    <div className="card" aria-label="build an agent">
      <h3>Build an agent</h3>
      <p className="muted">
        {next
          ? "From tools to an agent that runs for others. Each step is checked from what the platform holds."
          : "Every step is done. Use it again for the next agent: each one goes the same way."}
      </p>
      <ol className="checklist">
        {steps.map((s) => (
          <li key={s.id} className={s.done ? "done" : s === next ? "next" : undefined}>
            <span className="check" aria-hidden="true">{s.done ? "✓" : ""}</span>
            <div>
              <span>
                <strong>{s.title}</strong> {s.done && <span className="muted">done · {s.status}</span>}
                {s === next && <span className="badge badge-next">next</span>}
              </span>
              {!s.done && <div className="muted">{s.how}</div>}
              {!s.done && (
                <div className="row">
                  {s.links.map((l) => <a key={l.view} href={formatRoute({ view: l.view })}>{l.label}</a>)}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}
