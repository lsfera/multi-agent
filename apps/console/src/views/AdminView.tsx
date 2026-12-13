import { useEffect, useState } from "react"
import { api } from "../api"
import { usePoll } from "../usePoll"

export function AdminView() {
  const settings = usePoll(api.settings, ["settings"])
  const agents = usePoll(api.agents, ["agents"])
  const [sod, setSod] = useState<boolean>()
  const [message, setMessage] = useState<string>()
  useEffect(() => {
    if (settings.data && sod === undefined) setSod(settings.data.separationOfDuties)
  }, [settings.data, sod])
  const save = async () => {
    try {
      await api.putSettings({ separationOfDuties: Boolean(sod) })
      setMessage("Saved.")
    } catch (e) {
      setMessage((e as Error).message)
    }
  }
  return (
    <section>
      <h2>Tenant settings</h2>
      <div className="card">
        <label>
          <input type="checkbox" checked={sod ?? true} onChange={(e) => setSod(e.target.checked)} />{" "}
          Separation of duties: nobody can approve their own request
        </label>
        <p className="muted">
          Turning this off lets a requester who is also an approver decide their own requests. Changes are recorded in
          the audit trail.
        </p>
        <button className="primary" onClick={() => void save()}>Save</button>
        {message && <span className="muted"> {message}</span>}
      </div>
      <h3>Agents</h3>
      {agents.data?.map((a) => (
        <div className="card" key={a.id}>
          <div>
            <strong>{a.name}</strong>{" "}
            <span className="muted">{a.id} · risk tier {a.riskTier} · up to {a.limits.maxSteps} steps</span>
          </div>
          <div className="muted">{a.description}</div>
          <table>
            <thead>
              <tr>
                <th>Tool</th>
                <th>Effect</th>
                <th>Data</th>
                <th>Capability</th>
                <th>Description</th>
              </tr>
            </thead>
            <tbody>
              {a.tools.map((t) => (
                <tr key={t.name}>
                  <td>
                    <code>{t.name}</code>
                  </td>
                  <td>
                    <span className={`badge badge-${t.sideEffect === "write" ? "pending" : "approved"}`}>
                      {t.sideEffect}
                    </span>
                  </td>
                  <td>{t.classification}</td>
                  <td>{t.capability}</td>
                  <td>{t.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="muted">Which calls need approval is decided by policy, not by the agent.</div>
        </div>
      ))}
    </section>
  )
}
