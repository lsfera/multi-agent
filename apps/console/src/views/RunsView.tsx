import type { Run } from "@agent-platform/control-api/types"
import { useEffect, useState } from "react"
import { api } from "../api"
import { formatRoute, go } from "../route"
import { RunPage } from "../run/RunPage"
import { useRun } from "../run/useRun"
import { Loading, RunLink, When } from "../ui"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"

/** The lists a person usually looks for: what is going on, what waits for someone, what went wrong. */
const FILTERS = {
  all: { label: "All", keep: (_: Run) => true },
  active: { label: "Under way", keep: (r: Run) => r.status === "running" || r.status === "waiting_approval" },
  waiting: { label: "Waiting for approval", keep: (r: Run) => r.status === "waiting_approval" },
  failed: { label: "Failed or stopped", keep: (r: Run) => r.status === "failed" || r.status === "cancelled" },
  trials: { label: "Trials and tests", keep: (r: Run) => r.trial === true }
} as const
type Filter = keyof typeof FILTERS

/** `run`: the run whose page is open, from the address. */
export function RunsView({ run }: { run?: string | undefined }) {
  if (run !== undefined) {
    return (
      <section>
        <a className="button" href={formatRoute({ view: "operator" })}>← All runs</a>
        <Selected id={run} />
      </section>
    )
  }
  return <RunList />
}

function RunList() {
  const runs = usePoll(api.runs, ["runs"])
  const [filter, setFilter] = useState<Filter>("all")
  const [search, setSearch] = useState("")
  const words = search.trim().toLowerCase()
  const newest = [...(runs.data ?? [])]
    .filter(FILTERS[filter].keep)
    .filter((r) => words === "" || [r.id, r.agentId, r.requester].some((x) => x.toLowerCase().includes(words)))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const count = (f: Filter) => (runs.data ?? []).filter(FILTERS[f].keep).length
  return (
    <section>
      <h2>Runs</h2>
      {runs.error && <p className="error">{runs.error}</p>}
      {!runs.data && !runs.error && <Loading />}
      {runs.data && runs.data.length > 0 && (
        <div className="row wrapping filters">
          <div className="row wrapping" role="group" aria-label="Show">
            {(Object.keys(FILTERS) as Filter[]).map((f) => (
              <button
                key={f}
                className={f === filter ? "tab active" : "tab"}
                aria-pressed={f === filter}
                onClick={() => setFilter(f)}
              >
                {FILTERS[f].label} <span className="muted">{count(f)}</span>
              </button>
            ))}
          </div>
          <input
            type="search"
            aria-label="Find a run"
            placeholder="Find by run, agent or person"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      )}
      {newest.length > 0 && (
        <table className="clickable">
          <thead>
            <tr>
              <th>Run</th>
              <th>Agent</th>
              <th>Requested by</th>
              <th>Status</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {newest.map((r) => (
              <tr key={r.id} onClick={() => go({ view: "operator", run: r.id })}>
                <td>
                  <RunLink id={r.id} /> {r.trial && <Badge text={r.summary.test === undefined ? "trial" : "test"} />}
                </td>
                <td>{r.agentId}</td>
                <td>{r.requester}</td>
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
      {runs.data?.length === 0 && (
        <p className="muted">
          No runs yet. A run appears here when someone starts a job, a schedule or a webhook starts one, or an agent is
          tried.
        </p>
      )}
      {runs.data && runs.data.length > 0 && newest.length === 0 && (
        <p className="muted">No run matches. Choose "All" or clear the search.</p>
      )}
    </section>
  )
}

/** A run is known once its worker has reported it, a moment after it is started: only a long silence is an error. */
const PATIENCE_MS = 10_000

function Selected({ id }: { id: string }) {
  const { detail, error, refresh } = useRun(id)
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PATIENCE_MS)
    return () => clearTimeout(timer)
  }, [])
  if (detail) return <RunPage key={id} detail={detail} onChanged={() => void refresh()} />
  const notYet = error !== undefined && !late && error.includes("not found")
  return (
    <div>
      <h3 className="run-title">{id}</h3>
      {error && !notYet ? <p className="error">{error}</p> : (
        <p className="muted" role="status">
          {error ? "Waiting for the run to start…" : "Loading…"}
        </p>
      )}
    </div>
  )
}
