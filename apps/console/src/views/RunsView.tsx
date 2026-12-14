import { useState } from "react"
import { api } from "../api"
import { RunPage } from "../run/RunPage"
import { useRun } from "../run/useRun"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"

/** `run`: one to show first, such as a trial just started. */
export function RunsView({ run }: { run?: string | undefined }) {
  const [selected, setSelected] = useState(run)
  const runs = usePoll(api.runs, ["runs"])
  if (selected) {
    return (
      <section>
        <button onClick={() => setSelected(undefined)}>← All runs</button>
        <Selected id={selected} />
      </section>
    )
  }
  const newest = [...(runs.data ?? [])].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  return (
    <section>
      <h2>Runs</h2>
      {runs.error && <p className="error">{runs.error}</p>}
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
            <tr key={r.id} onClick={() => setSelected(r.id)}>
              <td>
                <button className="link">{r.id}</button>{" "}
                {r.trial && <Badge text={r.summary.test === undefined ? "trial" : "test"} />}
              </td>
              <td>{r.agentId}</td>
              <td>{r.requester}</td>
              <td>
                <Badge text={r.status} />
              </td>
              <td>{new Date(r.startedAt).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {runs.data?.length === 0 && <p className="muted">No runs yet.</p>}
    </section>
  )
}

function Selected({ id }: { id: string }) {
  const { detail, error, refresh } = useRun(id)
  if (!detail) return <p className="muted">{error ?? "Loading"}</p>
  return <RunPage key={id} detail={detail} onChanged={() => void refresh()} />
}
