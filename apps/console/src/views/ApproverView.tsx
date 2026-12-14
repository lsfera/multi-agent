import type { Approval } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api, ApiError } from "../api"
import { usePoll } from "../usePoll"

const loadPending = () => api.approvals("pending")
const loadAll = () => api.approvals()

export function ApproverView() {
  const pending = usePoll(loadPending, ["approvals"])
  const all = usePoll(loadAll, ["approvals"])
  const history = (all.data ?? []).filter((a) => a.status !== "pending")
  return (
    <section>
      <h2>Approvals waiting for you</h2>
      {pending.error && <p className="error">{pending.error}</p>}
      {pending.data?.length === 0 && <p className="muted">Nothing is waiting.</p>}
      {pending.data?.map((a) => (
        <ApprovalCard
          key={a.id}
          approval={a}
          onDone={() => {
            void pending.refresh()
            void all.refresh()
          }}
        />
      ))}
      <h3>Recently decided</h3>
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Tool</th>
            <th>Amount</th>
            <th>Requester</th>
            <th>Decision</th>
            <th>By</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {history.map((a) => (
            <tr key={a.id}>
              <td>{a.runId}</td>
              <td>{a.tool}</td>
              <td>{a.amount}</td>
              <td>{a.requester}</td>
              <td>
                <Badge text={a.status} />
              </td>
              <td>{a.decidedBy}</td>
              <td>{a.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

export function ApprovalCard({ approval, onDone }: { approval: Approval; onDone: () => void }) {
  const [reason, setReason] = useState("")
  const [message, setMessage] = useState<string>()
  const decide = async (approved: boolean) => {
    try {
      await api.decide(approval.id, approved, reason || undefined)
      onDone()
    } catch (e) {
      setMessage(
        e instanceof ApiError && e.status === 403
          ? "You are not allowed to decide this request. If separation of duties is on, you cannot approve your own request."
          : (e as Error).message
      )
    }
  }
  return (
    <div className="card">
      <div>
        <strong>{approval.tool ?? "Action"}</strong> for run <code>{approval.runId}</code>
      </div>
      {approval.toolDescription && <div className="muted">{approval.toolDescription}</div>}
      <dl>
        {Object.entries(approval.summary ?? { amount: approval.amount }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{String(v)}</dd>
          </div>
        ))}
      </dl>
      <div className="muted">Requested by {approval.requester}</div>
      <input placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="row">
        <button className="primary" onClick={() => void decide(true)}>Approve</button>
        <button onClick={() => void decide(false)}>Reject</button>
      </div>
      {message && <p className="error">{message}</p>}
    </div>
  )
}

export function Badge({ text }: { text: string }) {
  return <span className={`badge badge-${text}`}>{text.replaceAll("_", " ")}</span>
}
