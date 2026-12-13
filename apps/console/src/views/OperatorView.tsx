import { useCallback, useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"

export function OperatorView() {
  const [selected, setSelected] = useState<string>()
  const runs = usePoll(api.runs, ["runs"])
  return (
    <section className="split">
      <div>
        <h2>Runs</h2>
        {runs.error && <p className="error">{runs.error}</p>}
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Agent</th>
              <th>Status</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.data?.map((r) => (
              <tr key={r.id} className={r.id === selected ? "selected" : ""} onClick={() => setSelected(r.id)}>
                <td>{r.id}</td>
                <td>{r.agentId}</td>
                <td>
                  <Badge text={r.status} />
                </td>
                <td>{new Date(r.startedAt).toLocaleTimeString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {runs.data?.length === 0 && <p className="muted">No runs yet.</p>}
      </div>
      <div>
        {selected
          ? <RunDetail id={selected} onChanged={() => void runs.refresh()} />
          : <p className="muted">Select a run to inspect it.</p>}
      </div>
    </section>
  )
}

function RunDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const load = useCallback(() => api.run(id), [id])
  const detail = usePoll(load, ["runs"])
  const [armed, setArmed] = useState(false)
  const [message, setMessage] = useState<string>()
  if (!detail.data) return <p className="muted">{detail.error ?? "Loading"}</p>
  const { run, audit } = detail.data
  const active = run.status === "running" || run.status === "waiting_approval"
  const kill = async () => {
    if (!armed) {
      setArmed(true)
      return
    } // two clicks, so a kill is never accidental
    try {
      await api.kill(id)
      setMessage("Kill requested.")
      setArmed(false)
      onChanged()
      void detail.refresh()
    } catch (e) {
      setMessage((e as Error).message)
    }
  }
  return (
    <div className="card">
      <h3>
        {run.id} <Badge text={run.status} />
      </h3>
      <div className="muted">Agent {run.agentId}, requested by {run.requester}</div>
      <dl>
        {Object.entries(run.summary).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{short(String(v))}</dd>
          </div>
        ))}
      </dl>
      <h4>Timeline</h4>
      <ol className="timeline">
        {audit.map((a, i) => (
          <li key={i}>
            <span className="muted">{new Date(a.ts).toLocaleTimeString()}</span> <code>{a.step}</code> {a.outcome}
          </li>
        ))}
      </ol>
      {active && (
        <button className={armed ? "danger" : ""} onClick={() => void kill()}>
          {armed ? "Click again to kill this run" : "Kill run"}
        </button>
      )}
      {message && <p className="muted">{message}</p>}
    </div>
  )
}
