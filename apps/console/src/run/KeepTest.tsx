import type { Match } from "@agent-platform/contracts"
import type { RunDetail } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { expectationsOf, type ExpectRow, keptEndOf, proposeExpectations, suggestedTestId } from "./model"

const MATCHES: Record<Match, string> = { equals: "is", same_items: "has the same items as", contains: "contains" }
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/

/**
 * Keeps a finished run as a test of its agent: what it was given, what each tool answered and what the person said,
 * and what its end must hold, proposed from this run and edited here. A test answers from that recording, so running
 * it calls nothing; the model is live.
 */
export function KeepTest({ detail }: { detail: RunDetail }) {
  const end = keptEndOf(detail)
  const [open, setOpen] = useState(false)
  const [id, setId] = useState(() => suggestedTestId(detail))
  const [name, setName] = useState(() => `Kept from ${detail.run.id}`.slice(0, 100))
  const [rows, setRows] = useState(() => proposeExpectations(end?.fields ?? {}))
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  const [kept, setKept] = useState<string>()
  if (!end) return null
  if (kept) return <p className="muted" role="status">{kept}</p>
  if (!open) return <button onClick={() => setOpen(true)}>Keep as a test</button>
  const change = (at: number, over: Partial<ExpectRow>) => setRows(rows.map((r, i) => i === at ? { ...r, ...over } : r))
  const expect = expectationsOf(rows)
  const left = Object.keys(end.fields).filter((k) => !rows.some((r) => r.field === k))
  const complete = ID.test(id) && name.trim() !== "" && Object.keys(expect).length > 0
  const keep = async () => {
    setSending(true)
    try {
      const saved = await api.keepTest(detail.run.id, { id, name: name.trim(), expect })
      setKept(`Kept as test ${saved.id} of ${detail.run.agentId}. Run it from Agents, under the agent's tests.`)
    } catch (e) {
      setError((e as Error).message)
      setSending(false)
    }
  }
  return (
    <form
      className="card"
      aria-label="keep as a test"
      onSubmit={(e) => {
        e.preventDefault()
        void keep()
      }}
    >
      <h4>Keep as a test of {detail.run.agentId}</h4>
      <p className="muted">
        The test keeps this run's input, what each tool answered and what the person said. When it runs, the model is
        live and tools are answered from that recording: a call the recording does not have fails the test, and nothing
        is sent to any system. Whoever may read runs can read it, so it holds whatever this run read.
      </p>
      <div className="row">
        <input aria-label="test id" value={id} maxLength={63} onChange={(e) => setId(e.target.value)} />
        <input
          aria-label="test name"
          className="grow"
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      {!ID.test(id) && <p className="error">The id is lower case letters, digits and "-".</p>}
      <fieldset>
        <legend>What {end.what} must hold</legend>
        {rows.map((r, i) => (
          <div className="row" key={r.field}>
            <label>
              <input
                type="checkbox"
                aria-label={`check ${r.field}`}
                checked={r.include}
                onChange={(e) => change(i, { include: e.target.checked })}
              />{" "}
              {r.field}
            </label>
            <select
              aria-label={`how ${r.field} is checked`}
              value={r.match}
              onChange={(e) => change(i, { match: e.target.value as Match })}
            >
              {Object.entries(MATCHES).map(([m, text]) => <option key={m} value={m}>{text}</option>)}
            </select>
            <input
              aria-label={`expected ${r.field}`}
              className="grow"
              value={r.value}
              maxLength={2000}
              onChange={(e) => change(i, { value: e.target.value })}
            />
          </div>
        ))}
        {rows.length === 0 && <p className="muted">Nothing here can be checked: no field is a value or a list.</p>}
        {left.length > 0 && <p className="muted">Not checkable, so left out: {left.join(", ")}.</p>}
      </fieldset>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={sending || !complete}>Keep test</button>
        <button type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  )
}
