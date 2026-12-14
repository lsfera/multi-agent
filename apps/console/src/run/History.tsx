import type { ModelCall, RunDetail, RunEvent } from "@agent-platform/control-api/types"
import { useEffect, useRef, useState } from "react"
import { duration, entriesOf, type Entry, type Group } from "./model"

const FILTERS: Array<{ id: Group | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "model", label: "Model" },
  { id: "tools", label: "Tools" },
  { id: "governance", label: "Policy and approvals" },
  { id: "conversation", label: "Conversation" },
  { id: "audit", label: "Audit log" }
]

export const Json = ({ value }: { value: unknown }) => <pre className="json">{JSON.stringify(value, null, 2)}</pre>

/** The record of a run, one entry a line, opened for what it holds. */
export function History(
  { detail, open, onOpen }: { detail: RunDetail; open: string[]; onOpen: (id: string[]) => void }
) {
  const [filter, setFilter] = useState<Group | "all">("all")
  const [newest, setNewest] = useState(false)
  const [json, setJson] = useState(false)
  const rows = useRef(new Map<string, HTMLLIElement>())
  const all = entriesOf(detail)
  const shown = all.filter((e) => filter === "all" || e.group === filter)
  if (newest) shown.reverse()
  // Opening from the timeline brings the entry into view.
  const last = open.at(-1)
  useEffect(() => {
    if (last) rows.current.get(last)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [last])
  const toggle = (id: string) => onOpen(open.includes(id) ? open.filter((x) => x !== id) : [...open, id])
  const everything = shown.length > 0 && shown.every((e) => open.includes(e.id))
  return (
    <div>
      <div className="row wrapping">
        {FILTERS.map((f) => (
          <button key={f.id} className={f.id === filter ? "tab active" : "tab"} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
        <span className="grow" />
        <button onClick={() => setNewest(!newest)}>{newest ? "Newest first" : "Oldest first"}</button>
        <button onClick={() => onOpen(everything ? [] : shown.map((e) => e.id))}>
          {everything ? "Collapse all" : "Expand all"}
        </button>
        <button className={json ? "tab active" : "tab"} aria-pressed={json} onClick={() => setJson(!json)}>JSON</button>
      </div>
      {json
        ? <Json value={shown.map((e) => e.event ?? e.audit)} />
        : (
          <ol className="history">
            {shown.map((e) => (
              <li
                key={e.id}
                ref={(el) => {
                  if (el) rows.current.set(e.id, el)
                }}
              >
                <button
                  type="button"
                  className="history-line"
                  aria-expanded={open.includes(e.id)}
                  onClick={() => toggle(e.id)}
                >
                  <span className="muted">{new Date(e.ts).toLocaleTimeString()}</span>
                  <span className={`chip chip-${e.group}`}>{e.group}</span>
                  <span className="grow">
                    {e.failed && <b className="tl-failed" aria-label="failed">✕</b>}
                    {e.title}
                  </span>
                  <span className="muted">{open.includes(e.id) ? "▾" : "▸"}</span>
                </button>
                {open.includes(e.id) && <Content entry={e} />}
              </li>
            ))}
          </ol>
        )}
      {shown.length === 0 && <p className="muted">Nothing of this kind.</p>}
    </div>
  )
}

function Content({ entry }: { entry: Entry }) {
  if (entry.audit) {
    return (
      <div className="history-body">
        <Json value={entry.audit} />
      </div>
    )
  }
  return (
    <div className="history-body">
      <EventContent event={entry.event} />
    </div>
  )
}

function EventContent({ event: e }: { event: RunEvent }) {
  const retry = e.attempt > 1 && <p className="muted">Attempt {e.attempt}</p>
  switch (e.kind) {
    case "input":
      return (
        <>
          {retry}
          <p className="muted">Agent {e.agentId}, requested by {e.requester}</p>
          <Json value={e.input} />
        </>
      )
    case "model":
      return (
        <>
          {retry}
          {e.calls.length === 0 && <p className="muted">No model was called for this step.</p>}
          {e.calls.map((c, i) => <Call key={i} call={c} />)}
          {"proposal" in e
            ? (
              <>
                <h5>Read as</h5>
                <Json value={e.proposal} />
              </>
            )
            : <p className="error">{e.problem}</p>}
        </>
      )
    case "policy":
      return (
        <>
          {retry}
          <p>{"decision" in e ? `Decision: ${e.decision.replace("_", " ")}` : `No decision: ${e.problem}`}</p>
          <Json value={e.args} />
        </>
      )
    case "approval":
      return (
        <>
          {retry}
          <p className="muted">Request {e.approvalId}, amount {e.amount}</p>
          <Json value={e.args} />
        </>
      )
    case "tool_call":
      return (
        <>
          {retry}
          <p className="muted">
            {e.replayed ? "A test: answered from the recording, nothing was called · " : ""}
            {e.sideEffect === "write" ? "Changes something" : "Reads only"}
            {e.approved ? ", approved" : ""} · idempotency key <code>{e.idempotencyKey}</code>
          </p>
          <Json value={e.args} />
        </>
      )
    case "tool_result":
      return (
        <>
          {retry}
          <p className="muted">Took {duration(e.durationMs)}</p>
          {e.ok ? <Json value={e.result} /> : <p className="error">{e.problem}</p>}
        </>
      )
    case "not_recorded":
      return (
        <>
          {retry}
          <p className="error">
            A test answers from what was recorded when it was kept, and this was not: {e.what === "reply"
              ? "the person said nothing more"
              : `${e.what === "approval" ? "the approval of " : ""}${e.tool}`}.
          </p>
          <Json value={e.args} />
        </>
      )
    case "would_write":
      return (
        <>
          {retry}
          <p className="muted">
            A trial changes nothing: this is the call it would have made, with what it would have sent.
          </p>
          <Json value={e.args} />
        </>
      )
    case "message":
      return <p className="wrap">{e.text}</p>
  }
}

/** One request to a model and what it answered, in full. */
function Call({ call: c }: { call: ModelCall }) {
  return (
    <div className="call">
      <dl>
        <div>
          <dt>Model</dt>
          <dd>{c.provider ? `${c.provider} · ` : ""}{c.model}</dd>
        </div>
        <div>
          <dt>Ran in</dt>
          <dd>{c.ranIn === "box" ? "the box" : "the worker"}, {duration(c.durationMs)}</dd>
        </div>
        {c.response && (
          <div>
            <dt>Tokens</dt>
            <dd>
              {c.response.usage.inputTokens} in, {c.response.usage.outputTokens} out · stopped: {c.response.stop}
            </dd>
          </div>
        )}
      </dl>
      <details>
        <summary>System prompt</summary>
        <pre className="prompt">{c.system}</pre>
      </details>
      <details>
        <summary>Prompt</summary>
        <pre className="prompt">{c.user}</pre>
      </details>
      <details>
        <summary>Tools offered: {c.tools.map((t) => t.name).join(", ") || "none"}</summary>
        <Json value={c.tools} />
      </details>
      <h5>Answer</h5>
      {!c.response && <p className="error">The call gave no answer.</p>}
      {c.response?.text && <p className="wrap">{c.response.text}</p>}
      {c.response?.call && (
        <>
          <p>
            Called <code>{c.response.call.name}</code>
          </p>
          <Json value={c.response.call.input} />
        </>
      )}
    </div>
  )
}
