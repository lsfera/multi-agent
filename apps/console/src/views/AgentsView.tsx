import type { AgentSpecData, DefinitionsView } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { openRun } from "../route"
import { short } from "../short"
import { ConfirmButton, Loading, Missing } from "../ui"
import { usePoll } from "../usePoll"
import { AgentTests } from "./AgentTests"

type Saved = DefinitionsView["agents"][number]

export function AgentsView() {
  const view = usePoll(api.definitions, ["agents", "integrations"])
  const [adding, setAdding] = useState(false)
  return (
    <section>
      <h2>Agents</h2>
      <p className="muted">
        Agents made here are stored by the platform and served by the generic worker. Try one here: it reads for real
        and stops before its first change. To run it for others, make a job for it under Jobs; a manager admits the job.
        Agents defined in git are changed in git, not here.
      </p>
      {view.error && <p className="error">{view.error}</p>}
      {!view.data && !view.error && <Loading />}
      {view.data?.agents.length === 0 && (
        <p className="muted">
          No agents have been made here yet.
          {view.data.canCreate && view.data.tools.length === 0
            ? " An agent needs tools: add an API under APIs or install a server from the Catalog first."
            : ""}
        </p>
      )}
      {view.data?.agents.map((a) => (
        <SavedAgent
          key={a.id}
          agent={a}
          tools={view.data!.tools}
          canChange={view.data!.canCreate}
          canTry={view.data!.canTry}
          onChanged={() => void view.refresh()}
        />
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

function SavedAgent(
  { agent: a, tools, canChange, canTry, onChanged }: {
    agent: Saved
    tools: DefinitionsView["tools"]
    canChange: boolean
    canTry: boolean
    onChanged: () => void
  }
) {
  const [editing, setEditing] = useState(false)
  const [trying, setTrying] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string>()
  if (editing) {
    return (
      <Form
        tools={tools}
        initial={a.spec}
        onClose={() => {
          setEditing(false)
          onChanged()
        }}
      />
    )
  }
  const remove = async () => {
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
        {a.spec.conversation ? " · talks with a person" : ""} · created by {a.createdBy}
        {a.updatedBy ? ` · changed by ${a.updatedBy}` : ""} · version {short(a.version)}
      </div>
      <div className="wrap">{a.spec.instructions}</div>
      <div className="muted">Tools: {a.spec.tools.join(", ")}</div>
      <details>
        <summary>JSON</summary>
        <pre>{JSON.stringify(a.spec, null, 2)}</pre>
      </details>
      <div className="row">
        {canTry && (
          <button
            className="primary"
            disabled={!a.ready}
            aria-expanded={trying && a.ready}
            onClick={() => setTrying(!trying)}
          >
            Try
          </button>
        )}
        <button aria-pressed={testing} onClick={() => setTesting(!testing)}>Tests</button>
        {canChange && <button onClick={() => setEditing(true)}>Edit</button>}
        {canChange && <ConfirmButton label="Delete" confirm="Click again to delete this agent" onConfirm={remove} />}
      </div>
      {canTry && !a.ready && (
        <p className="muted">
          It can be tried once the worker serves this version, a few seconds after it is saved. A worker that does not
          pick it up is not running, or cannot reach one of the agent's tools.
        </p>
      )}
      {trying && a.ready && <TryForm agent={a} onStarted={(runId) => openRun(runId, a.spec.conversation === true)} />}
      {testing && <AgentTests agentId={a.id} />}
      {error && <p className="error">{error}</p>}
    </div>
  )
}

/** What a trial is given: a first message for an agent that talks, otherwise named fields, as a job's input. */
function TryForm({ agent: a, onStarted }: { agent: Saved; onStarted: (runId: string) => void }) {
  const talks = a.spec.conversation === true
  const [message, setMessage] = useState("")
  const [inputs, setInputs] = useState([{ name: "question", value: "" }])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  const change = (at: number, over: Partial<{ name: string; value: string }>) =>
    setInputs(inputs.map((f, i) => i === at ? { ...f, ...over } : f))
  const names = inputs.map((f) => f.name.trim())
  const complete = talks ? message.trim() !== "" : names.every(Boolean) && new Set(names).size === names.length
  const start = async () => {
    setSending(true)
    try {
      const input = talks
        ? { message: message.trim() }
        : Object.fromEntries(inputs.map((f) => [f.name.trim(), f.value]))
      onStarted((await api.tryAgent(a.id, input)).runId)
    } catch (e) {
      setError((e as Error).message)
      setSending(false)
    }
  }
  return (
    <form
      className="card"
      aria-label={`try ${a.id}`}
      onSubmit={(e) => {
        e.preventDefault()
        void start()
      }}
    >
      <p className="muted">
        A trial runs this version as you: it reads for real, with the tenant's keys, and stops before its first change,
        showing what it would have sent. It is listed under Runs as a trial.
      </p>
      {talks
        ? (
          <input
            aria-label="Your first message"
            placeholder="What do you need?"
            maxLength={4000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        )
        : (
          <fieldset>
            <legend>What it is given</legend>
            {inputs.map((f, i) => (
              <div className="row" key={i}>
                <input
                  aria-label={`try input ${i + 1} name`}
                  value={f.name}
                  onChange={(e) => change(i, { name: e.target.value })}
                />
                <input
                  aria-label={`try input ${i + 1} value`}
                  className="grow"
                  value={f.value}
                  onChange={(e) => change(i, { value: e.target.value })}
                />
                <button type="button" onClick={() => setInputs(inputs.filter((_, x) => x !== i))}>Remove</button>
              </div>
            ))}
            <button type="button" onClick={() => setInputs([...inputs, { name: "", value: "" }])}>Add input</button>
          </fieldset>
        )}
      {error && <p className="error">{error}</p>}
      <div className="row wrapping">
        <button className="primary" disabled={sending || !complete}>{sending ? "Starting…" : "Start trial"}</button>
        {!complete && (
          <Missing
            items={talks
              ? ["a first message"]
              : [
                !names.every(Boolean) && "a name for each input",
                new Set(names).size !== names.length && "different names"
              ]}
          />
        )}
      </div>
    </form>
  )
}

interface Field {
  name: string
  type: "string" | "number" | "boolean"
  description: string
}

const ONE_HOUR = 3_600_000

/** Where a tool comes from, in the words of the console's pages. */
const SOURCE: Record<DefinitionsView["tools"][number]["source"], string> = {
  api: "API",
  database: "database",
  catalog: "catalog server"
}

const fieldsOf = (spec: AgentSpecData): Field[] =>
  Object.entries(spec.output).map(([name, f]) => ({ name, type: f.type, description: f.description }))

/** A new agent, or `initial` changed: saving that makes a new version, and whatever admitted the old one is stale. */
function Form(
  { tools, initial, onClose }: { tools: DefinitionsView["tools"]; initial?: AgentSpecData; onClose: () => void }
) {
  const [id, setId] = useState(initial?.id ?? "")
  const [name, setName] = useState(initial?.name ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [instructions, setInstructions] = useState(initial?.instructions ?? "")
  const [chosen, setChosen] = useState<string[]>(initial ? [...initial.tools] : [])
  const [fields, setFields] = useState<Field[]>(
    initial ? fieldsOf(initial) : [{ name: "answer", type: "string", description: "The answer" }]
  )
  const [provider, setProvider] = useState(initial?.model.provider ?? "")
  const [model, setModel] = useState(initial?.model.id ?? "")
  const [maxSteps, setMaxSteps] = useState(String(initial?.limits.maxSteps ?? 6))
  const [riskTier, setRiskTier] = useState(initial?.riskTier ?? "standard")
  const [conversation, setConversation] = useState(initial?.conversation === true)
  const [error, setError] = useState<string>()

  const change = (at: number, over: Partial<Field>) => setFields(fields.map((f, i) => i === at ? { ...f, ...over } : f))
  const named = fields.map((f) => f.name.trim())
  const complete = id && name && instructions && chosen.length > 0 && provider && model &&
    named.every(Boolean) && new Set(named).size === named.length && Number(maxSteps) >= 1

  const save = async () => {
    // What the form does not show is kept as it was: a token budget, an enum on an answer field.
    const { conversation: _, ...kept } = initial ?? {}
    const spec: AgentSpecData = {
      ...kept,
      id,
      name,
      description,
      riskTier,
      instructions,
      ...(conversation ? { conversation: true } : {}),
      tools: chosen,
      output: Object.fromEntries(
        fields.map((
          f
        ) => [f.name.trim(), { ...initial?.output[f.name.trim()], type: f.type, description: f.description }])
      ),
      limits: { approvalTimeoutMs: ONE_HOUR, ...initial?.limits, maxSteps: Number(maxSteps) },
      model: { ...initial?.model, provider, id: model }
    }
    try {
      await (initial ? api.updateAgent(spec) : api.createAgent(spec))
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div className="card" aria-label={initial ? `edit agent ${initial.id}` : "new agent"}>
      {initial && (
        <p className="muted">
          Saving makes a new version. A job that uses this agent leaves the catalog until a manager admits it again.
        </p>
      )}
      <label>
        Id{" "}
        <input
          value={id}
          placeholder="stock-helper"
          disabled={initial !== undefined}
          onChange={(e) => setId(e.target.value)}
        />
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
        {tools.length === 0 && (
          <p className="muted">
            Add an API under APIs, or install a server from the Catalog, first: an agent needs at least one tool.
          </p>
        )}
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
              {t.description} ({SOURCE[t.source]} {t.sourceId}, {t.classification}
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
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row wrapping">
        <button className="primary" disabled={!complete} onClick={() => void save()}>
          {initial ? "Save changes" : "Save agent"}
        </button>
        <button onClick={onClose}>Cancel</button>
        <Missing
          items={[
            !id && "an id",
            !name && "a name",
            !instructions && "instructions",
            chosen.length === 0 && "at least one tool",
            !provider && "a model provider",
            !model && "a model",
            !(Number(maxSteps) >= 1) && "at least one step",
            !named.every(Boolean) && "a name for each answer field",
            named.every(Boolean) && new Set(named).size !== named.length && "different answer field names"
          ]}
        />
      </div>
    </div>
  )
}
