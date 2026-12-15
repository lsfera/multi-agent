import type { RunDetail } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { ConfirmButton } from "../ui"
import { ApprovalCard, Badge } from "../views/ApproverView"
import { History, Json } from "./History"
import { KeepTest } from "./KeepTest"
import { duration, endOf, inputOf, isActive, outputOf, spansOf, totals } from "./model"
import { Timeline } from "./Timeline"

/** Saves what is on the page as a file, for whoever has to keep or check it. */
const download = (detail: RunDetail) => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: "application/json" }))
  const a = document.createElement("a")
  a.href = url
  a.download = `${detail.run.id}.json`
  a.click()
  URL.revokeObjectURL(url)
}

/** One run: what it was given and answered, what happened when, and everything that was recorded. */
export function RunPage({ detail, onChanged }: { detail: RunDetail; onChanged: () => void }) {
  const [open, setOpen] = useState<string[]>([])
  const [paused, setPaused] = useState<RunDetail>()
  const [message, setMessage] = useState<string>()
  const shown = paused ?? detail
  const { run } = shown
  const start = Date.parse(run.startedAt)
  const end = endOf(shown, Date.now())
  const sum = totals(shown)
  const output = outputOf(shown)
  const waiting = shown.approvals.filter((a) => a.status === "pending" && a.canDecide !== true)
  const kill = async () => {
    try {
      await api.kill(run.id)
      setMessage("Kill requested.")
      onChanged()
    } catch (e) {
      setMessage((e as Error).message)
    }
  }
  return (
    <div>
      <div className="row wrapping">
        <h3 className="grow run-title">
          {run.id} <Badge text={run.status} />
          {run.trial && <Badge text={run.summary.test === undefined ? "trial" : "test"} />}
        </h3>
        <button onClick={() => setPaused(paused ? undefined : detail)} aria-pressed={Boolean(paused)}>
          {paused ? "Resume updates" : "Pause updates"}
        </button>
        <button onClick={() => download(shown)}>Download JSON</button>
        {shown.canKill && isActive(run) && (
          <ConfirmButton label="Kill run" confirm="Click again to kill this run" onConfirm={kill} />
        )}
      </div>
      {message && <p className="muted" role="status">{message}</p>}
      {paused && <p className="notice">Updates are paused: what you see is the run as it was when you paused.</p>}
      {waiting.map((a) => (
        <p key={a.id} className="notice">
          Waiting for an approver to decide <strong>{a.tool ?? "an action"}</strong>
          {a.amount > 0 ? ` (amount ${a.amount})` : ""}, asked for by{" "}
          {a.requester}. An approver decides it under Approvals.
        </p>
      ))}
      {run.trial && (
        <p className="muted">
          {run.summary.test !== undefined
            ? "A test: the model is live, and tools are answered from what was recorded when the test was kept."
            : "A trial: it reads for real and stops before anything that would change something, which it records instead."}
        </p>
      )}

      <div className="stats">
        <Stat label="Duration" value={duration(end - start)} />
        <Stat label="Model calls" value={String(sum.modelCalls)} />
        <Stat label="Tokens in / out" value={`${sum.inputTokens} / ${sum.outputTokens}`} />
        <Stat label="Tool calls" value={String(sum.toolCalls)} />
      </div>

      <div className="card">
        <dl>
          <Field name="Agent">{run.agentId}</Field>
          <Field name="Requested by">{run.requester}</Field>
          <Field name="Outcome">{run.outcome?.replaceAll("_", " ") ?? "not yet"}</Field>
          <Field name="Started">{new Date(start).toLocaleString()}</Field>
          <Field name="Ended">{isActive(run) ? "still going" : new Date(end).toLocaleString()}</Field>
          <Field name="Trace">
            {shown.trace.url
              ? <a href={shown.trace.url} target="_blank" rel="noreferrer noopener">{shown.trace.id}</a>
              : <code>{shown.trace.id}</code>}
          </Field>
          {Object.entries(run.summary).filter(([k]) => k !== "outcome").map(([k, v]) => (
            <Field key={k} name={k}>{short(String(v))}</Field>
          ))}
        </dl>
      </div>

      {shown.approvals.filter((a) => a.status === "pending" && a.canDecide).map((a) => (
        <ApprovalCard key={a.id} approval={a} onDone={onChanged} />
      ))}

      <div className="boxes">
        <div>
          <h4>Input</h4>
          <Json value={inputOf(shown) ?? null} />
        </div>
        <div>
          <h4>Result</h4>
          {output
            ? <Json value={output} />
            : <p className="muted">{isActive(run) ? "Not finished yet." : "It finished without an answer."}</p>}
        </div>
      </div>

      {shown.canKeepTest && !isActive(run) && <KeepTest key={run.id} detail={shown} />}

      <h4>Timeline</h4>
      <Timeline
        spans={spansOf(shown, Date.now())}
        start={start}
        end={end}
        onOpen={(id) => setOpen((o) => [...o.filter((x) => x !== id), id])}
      />

      <h4>Event history</h4>
      <History detail={shown} open={open} onOpen={setOpen} />
    </div>
  )
}

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div className="stat">
    <span className="muted">{label}</span>
    <strong>{value}</strong>
  </div>
)

const Field = ({ name, children }: { name: string; children: React.ReactNode }) => (
  <div>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
)
