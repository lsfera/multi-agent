import { useEffect, useState } from "react";
import { api } from "../api";
import { usePoll } from "../usePoll";

export function AdminView() {
  const settings = usePoll(api.settings, 10_000);
  const agents = usePoll(api.agents, 10_000);
  const [sod, setSod] = useState<boolean>();
  const [message, setMessage] = useState<string>();
  useEffect(() => { if (settings.data && sod === undefined) setSod(settings.data.separationOfDuties); }, [settings.data, sod]);
  const save = async () => {
    try { await api.putSettings({ separationOfDuties: Boolean(sod) }); setMessage("Saved."); }
    catch (e) { setMessage((e as Error).message); }
  };
  return (
    <section>
      <h2>Tenant settings</h2>
      <div className="card">
        <label>
          <input type="checkbox" checked={sod ?? true} onChange={(e) => setSod(e.target.checked)} />{" "}
          Separation of duties: nobody can approve their own request
        </label>
        <p className="muted">Turning this off lets a requester who is also an approver decide their own requests. Changes are recorded in the audit trail.</p>
        <button className="primary" onClick={() => void save()}>Save</button>
        {message && <span className="muted"> {message}</span>}
      </div>
      <h3>Agents</h3>
      <table>
        <thead><tr><th>Agent</th><th>Risk tier</th><th>Capabilities</th></tr></thead>
        <tbody>{agents.data?.map((a) => (<tr key={a.id}><td>{a.name}</td><td>{a.riskTier}</td><td>{a.capabilities.join(", ")}</td></tr>))}</tbody>
      </table>
    </section>
  );
}
