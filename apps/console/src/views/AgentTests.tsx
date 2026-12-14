import type { AgentTestsView } from "@agent-platform/control-api/types"
import { useCallback, useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"

type Test = AgentTestsView["tests"][number]

/** A live model does not answer the same way every time, so each test runs this many times. */
const TIMES = 3

const MATCH_TEXT = { equals: "is", same_items: "has the items", contains: "contains" } as const

const checks = (t: Test) =>
  Object.entries(t.expect).map(([field, { match, value }]) => `${field} ${MATCH_TEXT[match]} ${value}`).join("; ")

/** An agent's tests, kept from its runs, and how they went against the version the worker serves. */
export function AgentTests(
  { agentId, onOpenRun }: { agentId: string; onOpenRun: (runId: string, chat: boolean) => void }
) {
  const load = useCallback(() => api.agentTests(agentId), [agentId])
  const view = usePoll(load, ["agents", "runs"])
  const [message, setMessage] = useState<string>()
  const [error, setError] = useState<string>()
  const run = async (tests?: string[]) => {
    try {
      const { runIds } = await api.runTests(agentId, { ...(tests ? { tests } : {}), times: TIMES })
      setError(undefined)
      setMessage(`Started ${runIds.length} test runs.`)
      void view.refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const v = view.data
  return (
    <div className="card" aria-label={`tests of ${agentId}`}>
      <h4>Tests</h4>
      {view.error && <p className="error">{view.error}</p>}
      {v && v.tests.length === 0 && (
        <p className="muted">
          No tests yet. Open a run of this agent that answered, or a trial that stopped at a write, and keep it as a
          test.
        </p>
      )}
      {v && v.tests.length > 0 && !v.version && (
        <p className="muted">No worker serves this agent, so its tests cannot run.</p>
      )}
      {v?.version && v.tests.length > 0 && (
        <p className="muted">
          Results are for version{" "}
          {short(v.version)}, the one the worker serves. Each test answers from its recording: the model is live,
          nothing is sent to any system.
        </p>
      )}
      {v?.tests.map((t) => (
        <TestRow
          key={t.id}
          agentId={agentId}
          test={t}
          canRun={v.canRun && v.version !== undefined}
          canWrite={v.canWrite}
          onRun={() => void run([t.id])}
          onRemoved={() => void view.refresh()}
          onOpenRun={onOpenRun}
        />
      ))}
      {message && <p className="muted" role="status">{message}</p>}
      {error && <p className="error">{error}</p>}
      {v?.canRun && v.version && v.tests.length > 0 && (
        <div className="row">
          <button className="primary" onClick={() => void run()}>Run all ({TIMES} times each)</button>
        </div>
      )}
    </div>
  )
}

function TestRow(
  { agentId, test: t, canRun, canWrite, onRun, onRemoved, onOpenRun }: {
    agentId: string
    test: Test
    canRun: boolean
    canWrite: boolean
    onRun: () => void
    onRemoved: () => void
    onOpenRun: (runId: string, chat: boolean) => void
  }
) {
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string>()
  const r = t.results
  const done = r.passed + r.failed
  const problems = [...new Set(r.latest.flatMap((x) => x.problems ?? []))]
  const remove = async () => {
    if (!confirm) return setConfirm(true)
    setConfirm(false)
    try {
      await api.deleteTest(agentId, t.id)
      onRemoved()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="test" aria-label={`test ${t.id}`}>
      <div>
        <strong>{t.name}</strong> <span className="muted">{t.id}</span>{" "}
        {done > 0 && <Badge text={r.failed === 0 ? "pass" : "fail"} />}{" "}
        <span className="muted">
          {done === 0 && r.running === 0 ? "not run yet" : `passed ${r.passed} of ${done}`}
          {r.running > 0 ? ` · ${r.running} running` : ""}
        </span>
      </div>
      <div className="muted">
        Checks {t.ends.of === "write" ? `what it would send to ${t.ends.tool}` : "the answer"}: {checks(t)}{" "}
        · answers from {t.calls} tool {t.calls === 1 ? "call" : "calls"}
        {t.replies > 0 ? ` and ${t.replies} ${t.replies === 1 ? "reply" : "replies"}` : ""} · kept by {t.createdBy} from
        {" "}
        <button className="link" onClick={() => onOpenRun(t.fromRun, false)}>{t.fromRun}</button>
      </div>
      {problems.map((p) => <div key={p} className="error">{p}</div>)}
      {r.latest.length > 0 && (
        <div className="muted">
          Latest:{" "}
          {r.latest.map((x) => (
            <button key={x.runId} className="link" title={x.runId} onClick={() => onOpenRun(x.runId, false)}>
              {x.result}
            </button>
          ))}
        </div>
      )}
      <div className="row">
        {canRun && <button onClick={onRun}>Run {TIMES} times</button>}
        {canWrite && (
          <button className="danger" onClick={() => void remove()}>
            {confirm ? "Click again to remove this test" : "Remove"}
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  )
}
