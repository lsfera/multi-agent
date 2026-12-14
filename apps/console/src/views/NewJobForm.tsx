import type { NewJob } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { usePoll } from "../usePoll"

type Overlap = NonNullable<NewJob["schedule"]>["overlap"]

export function NewJobForm({ onClose }: { onClose: () => void }) {
  const view = usePoll(api.definitions, ["agents"])
  const [id, setId] = useState("")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [agentId, setAgentId] = useState("")
  const [inputs, setInputs] = useState([{ name: "question", value: "" }])
  const [expected, setExpected] = useState<Array<{ name: string; value: string }>>([])
  const [manual, setManual] = useState(true)
  const [every, setEvery] = useState("")
  const [overlap, setOverlap] = useState<Overlap>("skip")
  const [error, setError] = useState<string>()

  const talks = view.data?.agents.some((a) => a.id === agentId && a.spec.conversation) === true
  const pick = (next: string) => {
    setAgentId(next)
    // What a person wants is said when they start a chat, so there is nothing to fill in here.
    const chats = view.data?.agents.some((a) => a.id === next && a.spec.conversation) === true
    if (chats && inputs.every((f) => !f.value)) setInputs([])
    if (chats) setEvery("")
  }
  const change = (at: number, over: Partial<{ name: string; value: string }>) =>
    setInputs(inputs.map((f, i) => i === at ? { ...f, ...over } : f))
  const expect = (at: number, over: Partial<{ name: string; value: string }>) =>
    setExpected(expected.map((f, i) => i === at ? { ...f, ...over } : f))
  const unique = (fields: ReadonlyArray<{ name: string }>) => {
    const names = fields.map((f) => f.name.trim())
    return names.every(Boolean) && new Set(names).size === names.length
  }
  const complete = id && name && agentId && (manual || every) && unique(inputs) && unique(expected)

  const save = async () => {
    try {
      await api.createJob({
        id,
        name,
        ...(description ? { description } : {}),
        agentId,
        input: Object.fromEntries(inputs.map((f) => [f.name.trim(), f.value])),
        manual,
        ...(every ? { schedule: { every, overlap } } : {}),
        ...(expected.length > 0
          ? { test: { expect: Object.fromEntries(expected.map((f) => [f.name.trim(), f.value])) } }
          : {})
      })
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div className="card" aria-label="new job">
      <label>
        Id <input value={id} placeholder="daily-stock" onChange={(e) => setId(e.target.value)} />
      </label>
      <label>
        Name <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Description <input value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label>
        Agent{" "}
        <select value={agentId} onChange={(e) => pick(e.target.value)}>
          <option value="">choose</option>
          {view.data?.agentIds.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </label>
      <fieldset>
        <legend>What every run is given</legend>
        {talks && (
          <p className="muted">
            This agent talks with a person: whoever starts it from Chat says what they want. Inputs here are optional.
          </p>
        )}
        {inputs.map((f, i) => (
          <div className="row" key={i}>
            <input
              aria-label={`input ${i + 1} name`}
              value={f.name}
              onChange={(e) => change(i, { name: e.target.value })}
            />
            <input
              aria-label={`input ${i + 1} value`}
              className="grow"
              value={f.value}
              onChange={(e) => change(i, { value: e.target.value })}
            />
            <button onClick={() => setInputs(inputs.filter((_, x) => x !== i))}>Remove</button>
          </div>
        ))}
        <button onClick={() => setInputs([...inputs, { name: "", value: "" }])}>Add input</button>
      </fieldset>
      <fieldset>
        <legend>Test: what the answer should hold (optional)</legend>
        {expected.map((f, i) => (
          <div className="row" key={i}>
            <input
              aria-label={`expected ${i + 1} name`}
              value={f.name}
              placeholder="answer field"
              onChange={(e) => expect(i, { name: e.target.value })}
            />
            <input
              aria-label={`expected ${i + 1} value`}
              className="grow"
              value={f.value}
              onChange={(e) => expect(i, { value: e.target.value })}
            />
            <button onClick={() => setExpected(expected.filter((_, x) => x !== i))}>Remove</button>
          </div>
        ))}
        <button onClick={() => setExpected([...expected, { name: "", value: "" }])}>Add expected field</button>
      </fieldset>
      <label>
        <input type="checkbox" checked={manual} onChange={() => setManual(!manual)} /> Can be started by hand
      </label>
      {!talks && (
        <label>
          Repeat every{" "}
          <input value={every} placeholder="empty: no schedule, or 1h, 1d" onChange={(e) => setEvery(e.target.value)} />
        </label>
      )}
      {every && (
        <label>
          If the last run is still going{" "}
          <select value={overlap} onChange={(e) => setOverlap(e.target.value as Overlap)}>
            <option value="skip">skip this one</option>
            <option value="buffer_one">start one afterwards</option>
            <option value="allow_all">run them together</option>
          </select>
        </label>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={!complete} onClick={() => void save()}>Save job</button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </div>
  )
}
