import type { JobView, RunDetail, User } from "@agent-platform/control-api/types"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, ApiError } from "../api"
import { formatRoute, go } from "../route"
import { isActive, type Item, linked, transcriptOf } from "../run/model"
import { RunPage } from "../run/RunPage"
import { useRun } from "../run/useRun"
import { Loading, When } from "../ui"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"

/** Talking with an agent on the left, what the run is doing on the right. */
export function ChatView(
  { user, job, run }: { user: User; job?: string | undefined; run?: string | undefined }
) {
  if (run === undefined) return <Start user={user} job={job} onOpen={(id) => go({ view: "chat", run: id })} />
  return <Chat key={run} id={run} onLeave={() => go({ view: "chat" })} />
}

/** The jobs this person may talk to, and the chats they had. */
function Start({ user, job, onOpen }: { user: User; job?: string | undefined; onOpen: (runId: string) => void }) {
  const jobs = usePoll(api.jobs, ["jobs", "agents"])
  const runs = usePoll(api.runs, ["runs"])
  const chats = (jobs.data ?? []).filter((j) => j.chat)
  const mayStart = chats.filter((j) =>
    j.manual && j.admission.status === "admitted" && j.admission.grants?.run.some((r) => user.roles.includes(r))
  )
  // The job asked for comes first.
  mayStart.sort((a, b) => Number(b.id === job) - Number(a.id === job))
  const agents = new Set(chats.map((j) => j.agentId))
  const mine = (runs.data ?? [])
    .filter((r) => r.requester === user.id && agents.has(r.agentId))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  return (
    <section>
      <h2>Chat</h2>
      {jobs.error && <p className="error">{jobs.error}</p>}
      {!jobs.data && !jobs.error && <Loading />}
      {jobs.data && mayStart.length === 0 && (
        <p className="muted">
          There is no agent you may talk to yet. A job whose agent holds a conversation appears here once a manager has
          admitted it and let your role run it.
        </p>
      )}
      {mayStart.map((j, i) => <Opening key={j.id} job={j} focus={i === 0} onStarted={onOpen} />)}
      {mine.length > 0 && (
        <>
          <h3>Your chats</h3>
          <table className="clickable">
            <tbody>
              {mine.map((r) => (
                <tr key={r.id} onClick={() => onOpen(r.id)}>
                  <td>
                    <a href={formatRoute({ view: "chat", run: r.id })}>
                      <When iso={r.startedAt} />
                    </a>
                  </td>
                  <td>{r.agentId}</td>
                  <td>
                    <Badge text={r.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  )
}

function Opening({ job, focus, onStarted }: { job: JobView; focus: boolean; onStarted: (runId: string) => void }) {
  const [text, setText] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  const start = async () => {
    setSending(true)
    try {
      onStarted((await api.runJob(job.id, text.trim())).runId)
    } catch (e) {
      setError((e as Error).message)
      setSending(false)
    }
  }
  return (
    <form
      className="card"
      aria-label={`chat ${job.id}`}
      onSubmit={(e) => {
        e.preventDefault()
        void start()
      }}
    >
      <strong>{job.name}</strong>
      {job.description && <span className="muted">{job.description}</span>}
      <div className="row">
        <input
          className="grow"
          aria-label="Your first message"
          placeholder="What do you need?"
          autoFocus={focus}
          maxLength={4000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button className="primary" disabled={sending || !text.trim()}>Start chat</button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

function Chat({ id, onLeave }: { id: string; onLeave: () => void }) {
  const { detail, error, refresh } = useRun(id)
  const changed = useCallback(() => void refresh(), [refresh])
  // A run is known once its worker has reported it, a moment after it is started: only a long silence is worth words.
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 10_000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <section className="chat-split">
      <div className="chat">
        <a className="button" href={formatRoute({ view: "chat" })}>← Chats</a>
        {detail
          ? <Conversation detail={detail} onChanged={changed} onNew={onLeave} />
          : <p className="muted">Starting the chat… {late && error}</p>}
      </div>
      <div className="chat-run">{detail && <RunPage detail={detail} onChanged={changed} />}</div>
    </section>
  )
}

function Conversation({ detail, onChanged, onNew }: { detail: RunDetail; onChanged: () => void; onNew: () => void }) {
  const [text, setText] = useState("")
  const [sent, setSent] = useState<number>()
  const [error, setError] = useState<string>()
  const list = useRef<HTMLOListElement>(null)
  const items = transcriptOf(detail)
  const { run, reply } = detail
  const question = reply?.question
  // Nothing more can be said to a question that has been answered, even before the run says so.
  const canSay = question !== undefined && sent !== question
  useEffect(() => {
    // The newest is at the end of the list, which scrolls by itself: a card waiting to be confirmed must not be hidden.
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [items.length, run.status])
  const attempt = async (f: () => Promise<unknown>) => {
    try {
      setError(undefined)
      await f()
    } catch (e) {
      setError((e as Error).message)
      setSent(undefined)
    }
    onChanged()
  }
  const send = () => {
    if (question === undefined || !text.trim()) return
    setSent(question)
    void attempt(async () => {
      await api.say(run.id, text.trim(), question)
      setText("")
    })
  }
  const waiting = run.status === "waiting_approval"
    ? "Waiting for an approval"
    : run.status === "waiting_input" && !reply
    ? "Waiting for the person who started this chat"
    : "The agent is working…"
  return (
    <>
      <ol ref={list} className="transcript" aria-live="polite">
        {items.map((item) => (
          <li key={item.id} className={`said said-${item.type}`}>
            <Said item={item} runActive={isActive(run)} attempt={attempt} />
          </li>
        ))}
      </ol>
      {error && <p className="error">{error}</p>}
      {isActive(run)
        ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              send()
            }}
          >
            <input
              className="grow"
              aria-label="Your message"
              placeholder={canSay ? "Your answer" : waiting}
              disabled={!canSay}
              maxLength={4000}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button className="primary" disabled={!canSay || !text.trim()}>Send</button>
            {reply && <button type="button" onClick={() => void attempt(() => api.endChat(run.id))}>End chat</button>}
          </form>
        )
        : <button className="primary" onClick={onNew}>Start new chat</button>}
    </>
  )
}

/** Text with its web addresses as links, each shown in full so it is plain where it leads. */
const Linked = ({ text }: { text: string }) => (
  <>
    {linked(text).map((p, i) => {
      const shown = p.href
        ? <a href={p.href} target="_blank" rel="noreferrer noopener">{p.text}</a>
        : p.text
      return p.strong ? <strong key={i}>{shown}</strong> : <span key={i}>{shown}</span>
    })}
  </>
)

function Said(
  { item, runActive, attempt }: {
    item: Item
    runActive: boolean
    attempt: (f: () => Promise<unknown>) => Promise<void>
  }
) {
  switch (item.type) {
    case "user":
    case "agent":
      return (
        <p className="bubble wrap">
          <Linked text={item.text} />
        </p>
      )
    case "chose":
      return <span className="muted">Agent chose tool: {item.tool}</span>
    case "tool":
      return (
        <span className="muted">
          {item.state === "running"
            ? `Running ${item.tool}…`
            : item.state === "done"
            ? `✓ ${item.tool} done`
            : item.state === "failed"
            ? `✕ ${item.tool} failed`
            : `${item.tool}: no answer was recorded`}
        </span>
      )
    case "approval": {
      const a = item.approval
      const pending = a?.status === "pending" && runActive
      const decide = (approved: boolean) =>
        attempt(() =>
          api.decide(a!.id, approved).catch((e: unknown) => {
            throw e instanceof ApiError && e.status === 403 ? new Error("You may not decide this request.") : e
          })
        )
      return (
        <div className="card confirm">
          <strong>Agent is ready to run the tool: {item.tool}</strong>
          <pre className="json">{JSON.stringify(item.args, null, 2)}</pre>
          {pending && a.canDecide && (
            <>
              <span>Please confirm to proceed.</span>
              <div className="row">
                <button className="primary" onClick={() => void decide(true)}>Confirm</button>
                <button onClick={() => void decide(false)}>Reject</button>
              </div>
            </>
          )}
          {pending && !a.canDecide && <span className="muted">Waiting for someone who may approve it.</span>}
          {a?.status === "approved" && <span className="muted">Confirmed by {a.decidedBy}</span>}
          {a?.status === "rejected" && <span className="muted">Rejected by {a.decidedBy}</span>}
          {a?.status === "pending" && !runActive && <span className="muted">Nobody confirmed it: it was not run.</span>}
        </div>
      )
    }
    case "held":
      return (
        <div className="card confirm">
          <strong>This is a trial: it stops here, before {item.tool}</strong>
          <pre className="json">{JSON.stringify(item.args, null, 2)}</pre>
          <span className="muted">
            That is what it would have sent. Nothing was sent, and nobody was asked to approve.
          </span>
        </div>
      )
    case "problem":
      return <p className="error">{item.text}</p>
    case "answer":
      return (
        <div className="bubble">
          {Object.entries(item.output).map(([k, v]) => (
            <p key={k} className="wrap">
              <span className="muted">{k}:</span> <Linked text={String(v)} />
            </p>
          ))}
        </div>
      )
    case "ended":
      return <span className="muted">Chat ended: {item.outcome.replaceAll("_", " ")}</span>
  }
}
