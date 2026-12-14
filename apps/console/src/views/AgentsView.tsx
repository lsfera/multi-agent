import type { AgentSpecData, DefinitionsView } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { usePoll } from "../usePoll"

export function AgentsView() {
  const view = usePoll(api.definitions, ["agents", "integrations"])
  const [adding, setAdding] = useState(false)
  return (
    <section>
      <h2>Agents</h2>
      <p className="muted">
        Agents made here are stored by the platform and served by the generic worker. To run one, make a job for it
        under Jobs; a manager admits the job. Agents defined in git are changed in git, not here.
      </p>
      {view.error && <p className="error">{view.error}</p>}
      {view.data?.agents.length === 0 && <p className="muted">No agents have been made here yet.</p>}
      {view.data?.agents.map((a) => (
        <Saved key={a.id} agent={a} canDelete={view.data!.canCreate} onChanged={() => void view.refresh()} />
      ))}
      {view.data?.canCreate && !adding && (
        <button className="primary" onClick={() => setAdding(true)}>New agent</button>
      )}
      {adding && view.data && (
        <Form
          tools={view.data.tools}
          onClose={() => {
            setAdding(false)
            void view.refresh()
          }}
        />
      )}
    </section>
  )
}

function Saved(
  { agent: a, canDelete, onChanged }: {
    agent: DefinitionsView["agents"][number]
    canDelete: boolean
    onChanged: () => void
  }
) {
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string>()
  const remove = async () => {
    if (!confirm) return setConfirm(true)
    setConfirm(false)
    try {
      await api.deleteAgent(a.id)
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="card" aria-label={`agent ${a.id}`}>
      <div>
        <strong>{a.id}</strong> <span className="muted">{a.spec.name}</span>{" "}
        <span className={`badge badge-${a.ready ? "approved" : "pending"}`}>
          {a.ready ? "served by the worker" : "waiting for the worker"}
        </span>
      </div>
      <div className="muted">
        {a.spec.model.provider} {a.spec.model.id} · up to {a.spec.limits.maxSteps} steps · {a.spec.riskTier}
        {a.spec.conversation ? " · talks with a person" : ""} · created by {a.createdBy} · version {short(a.version)}
      </div>
      <div className="wrap">{a.spec.instructions}</div>
      <div className="muted">Tools: {a.spec.tools.join(", ")}</div>
      <details>
        <summary>JSON</summary>
        <pre>{JSON.stringify(a.spec, null, 2)}</pre>
      </details>
      {canDelete && (
        <div className="row">
          <button className="danger" onClick={() => void remove()}>
            {confirm ? "Click again to delete this agent" : "Delete"}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  )
}

interface Field {
  name: string
  type: "string" | "number" | "boolean"
  description: string
}

const ONE_HOUR = 3_600_000

function Form({ tools, onClose }: { tools: DefinitionsView["tools"]; onClose: () => void }) {
  const [id, setId] = useState("")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [instructions, setInstructions] = useState("")
  const [chosen, setChosen] = useState<string[]>([])
  const [fields, setFields] = useState<Field[]>([{ name: "answer", type: "string", description: "The answer" }])
  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [maxSteps, setMaxSteps] = useState("6")
  const [riskTier, setRiskTier] = useState("standard")
  const [conversation, setConversation] = useState(false)
  const [error, setError] = useState<string>()

  const change = (at: number, over: Partial<Field>) => setFields(fields.map((f, i) => i === at ? { ...f, ...over } : f))
  const named = fields.map((f) => f.name.trim())
  const complete = id && name && instructions && chosen.length > 0 && provider && model &&
    named.every(Boolean) && new Set(named).size === named.length && Number(maxSteps) >= 1

  const save = async () => {
    const spec: AgentSpecData = {
      id,
      name,
      description,
      riskTier,
      instructions,
      ...(conversation ? { conversation: true } : {}),
      tools: chosen,
      output: Object.fromEntries(fields.map((f) => [f.name.trim(), { type: f.type, description: f.description }])),
      limits: { maxSteps: Number(maxSteps), approvalTimeoutMs: ONE_HOUR },
      model: { provider, id: model }
    }
    try {
      await api.createAgent(spec)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div className="card" aria-label="new agent">
      <label>
        Id <input value={id} placeholder="stock-helper" onChange={(e) => setId(e.target.value)} />
      </label>
      <label>
        Name <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Description <input value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label>
        Instructions
        <textarea rows={6} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </label>
      <label>
        <input
          type="checkbox"
          checked={conversation}
          onChange={(e) => {
            setConversation(e.target.checked)
            // Each question to the person is a step too.
            if (e.target.checked && maxSteps === "6") setMaxSteps("20")
          }}
        />{" "}
        It talks with a person: started with a message in Chat, it may ask for more
      </label>
      <fieldset className="choices">
        <legend>Tools</legend>
        {tools.length === 0 && <p className="muted">Add an API under APIs first: an agent needs at least one tool.</p>}
        {tools.map((t) => (
          <label key={t.name}>
            <input
              type="checkbox"
              checked={chosen.includes(t.name)}
              onChange={() =>
                setChosen(chosen.includes(t.name) ? chosen.filter((x) => x !== t.name) : [...chosen, t.name])}
            />{" "}
            {t.name}{" "}
            <span className="muted">
              {t.description} ({t.classification}
              {t.writes ? ", changes something" : ""})
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>What it must answer</legend>
        {fields.map((f, i) => (
          <div className="row" key={i}>
            <input
              aria-label={`field ${i + 1} name`}
              value={f.name}
              onChange={(e) => change(i, { name: e.target.value })}
            />
            <select
              aria-label={`field ${i + 1} type`}
              value={f.type}
              onChange={(e) => change(i, { type: e.target.value as Field["type"] })}
            >
              <option value="string">string</option>
              <option value="number">number</option>
              <option value="boolean">boolean</option>
            </select>
            <input
              aria-label={`field ${i + 1} description`}
              value={f.description}
              onChange={(e) => change(i, { description: e.target.value })}
            />
            {fields.length > 1 && <button onClick={() => setFields(fields.filter((_, x) => x !== i))}>Remove</button>}
          </div>
        ))}
        <button onClick={() => setFields([...fields, { name: "", type: "string", description: "" }])}>Add field</button>
      </fieldset>
      <label>
        Model provider{" "}
        <select value={provider} onChange={(e) => setProvider(e.target.value)}>
          <option value="">choose</option>
          <option value="ollama">ollama</option>
          <option value="anthropic">anthropic</option>
          <option value="openai">openai</option>
        </select>
      </label>
      <label>
        Model <input value={model} placeholder="qwen3.8:27b-mlx" onChange={(e) => setModel(e.target.value)} />
      </label>
      <label>
        Most steps{" "}
        <input type="number" min={1} max={25} value={maxSteps} onChange={(e) => setMaxSteps(e.target.value)} />
      </label>
      <label>
        Risk tier{" "}
        <select value={riskTier} onChange={(e) => setRiskTier(e.target.value)}>
          <option value="standard">standard</option>
          <option value="low_trust">low_trust (never sees restricted data)</option>
        </select>
      </label>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={!complete} onClick={() => void save()}>Save agent</button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </div>
  )
}
