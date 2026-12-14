import type { ApiPreview, Classification, IntegrationsView as View } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { usePoll } from "../usePoll"

export function IntegrationsView() {
  const view = usePoll(api.integrations, ["integrations"])
  const [adding, setAdding] = useState(false)
  return (
    <section>
      <h2>APIs</h2>
      <p className="muted">
        REST APIs turned into agent tools from their OpenAPI document. Agents get them through the generic worker, which
        calls only the operations listed here. One that changes something (a POST) is asked for approval on every call.
      </p>
      {view.error && <p className="error">{view.error}</p>}
      {view.data?.integrations.length === 0 && <p className="muted">No API integrations yet.</p>}
      {view.data?.integrations.map((i) => (
        <Saved key={i.id} integration={i} canDelete={view.data!.canCreate} onChanged={() => void view.refresh()} />
      ))}
      {view.data?.canCreate && !adding && (
        <button className="primary" onClick={() => setAdding(true)}>New API integration</button>
      )}
      {adding && view.data && (
        <Wizard
          keys={view.data.keys}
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
  { integration: i, canDelete, onChanged }: {
    integration: View["integrations"][number]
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
      await api.deleteIntegration(i.id)
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="card" aria-label={`integration ${i.id}`}>
      <div>
        <strong>{i.id}</strong> <span className="muted">{i.title}</span>
      </div>
      <div className="muted">{i.baseUrl} · created by {i.createdBy} · version {short(i.version)}</div>
      <div className="muted">
        {i.subscription ? `Key ${i.subscription.secret} in ${i.subscription.header}` : "No key"}
      </div>
      {!i.keyPermitted && <p className="error">This key may no longer be sent to this host.</p>}
      <ul>
        {i.tools.map((t) => (
          <li key={t.name}>
            <strong>{t.name}</strong>: {t.description}{" "}
            <span className="muted">
              ({t.classification}
              {t.method === "POST" ? ", changes something" : ""}
              {t.amountParam ? `, amount in ${t.amountParam}` : ""})
            </span>
          </li>
        ))}
      </ul>
      {canDelete && (
        <div className="row">
          <button className="danger" onClick={() => void remove()}>
            {confirm ? "Click again to delete this integration" : "Delete"}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  )
}

const STEPS = ["Import", "Operations", "Describe", "Authentication", "Review"] as const
const LEVELS: Classification[] = ["public", "internal", "confidential", "restricted"]
const DEFAULT_HEADER = "Ocp-Apim-Subscription-Key"

interface Said {
  description: string
  classification: Classification
  amountParam?: string
}

const hostOf = (url: string) => URL.canParse(url) ? new URL(url).hostname : ""

function Wizard({ keys, onClose }: { keys: View["keys"]; onClose: () => void }) {
  const [step, setStep] = useState(0)
  const [text, setText] = useState("")
  const [read, setRead] = useState<{ document: unknown; preview: ApiPreview }>()
  const [id, setId] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [chosen, setChosen] = useState<string[]>([])
  const [said, setSaid] = useState<Record<string, Said>>({})
  const [needsKey, setNeedsKey] = useState(false)
  const [header, setHeader] = useState(DEFAULT_HEADER)
  const [secret, setSecret] = useState("")
  const [error, setError] = useState<string>()

  const host = hostOf(baseUrl)
  const usable = keys.filter((k) => k.hosts.includes(host))
  // A secret picked for another host does not carry over when the address changes.
  const key = usable.some((k) => k.secret === secret) ? secret : ""
  const offered = read?.preview.operations ?? []
  const picked = offered.filter((o) => chosen.includes(o.id))
  const wordsFor = (o: ApiPreview["operations"][number]): Said =>
    said[o.id] ?? { description: o.summary || `${o.method} ${o.path}`, classification: "confidential" }

  const readDocument = async () => {
    setError(undefined)
    let document: unknown
    try {
      document = JSON.parse(text)
    } catch {
      return setError("This is not JSON. Paste or choose an OpenAPI 3 document in JSON.")
    }
    try {
      const preview = await api.previewIntegration(document)
      setRead({ document, preview })
      setBaseUrl(preview.suggestedBaseUrl ?? "")
      setChosen([])
      setSaid({})
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const save = async () => {
    setError(undefined)
    try {
      await api.createIntegration({
        id,
        baseUrl,
        document: read!.document,
        operations: picked.map((o) => ({ id: o.id, ...wordsFor(o) })),
        ...(needsKey ? { subscription: { header, secret: key } } : {})
      })
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const ready = [
    Boolean(read && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) && host),
    picked.length > 0,
    picked.every((o) => wordsFor(o).description.trim()),
    !needsKey || Boolean(header.trim() && key),
    true
  ][step]

  return (
    <div className="card" aria-label="new integration">
      <ol className="steps">
        {STEPS.map((name, i) => <li key={name} aria-current={i === step ? "step" : undefined}>{name}</li>)}
      </ol>

      {step === 0 && (
        <>
          <p className="muted">An OpenAPI 3 document in JSON, up to 1 MiB.</p>
          <input
            type="file"
            aria-label="OpenAPI file"
            accept=".json,application/json"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (!file) return
              setRead(undefined)
              void file.text().then(setText)
            }}
          />
          <textarea
            aria-label="OpenAPI document"
            rows={8}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setRead(undefined)
            }}
          />
          <div className="row">
            <button disabled={!text.trim()} onClick={() => void readDocument()}>Read document</button>
          </div>
          {read && (
            <>
              <p className="muted">{read.preview.title}: {offered.length} operations.</p>
              <label>
                Name <input value={id} placeholder="parcels" onChange={(e) => setId(e.target.value)} />{" "}
                <span className="muted">lower-case letters, digits and dashes; tools are named after it</span>
              </label>
              <label>
                Base URL <input size={50} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
              </label>
            </>
          )}
        </>
      )}

      {step === 1 && (
        <>
          <p className="muted">
            Only the operations ticked here become tools. One added to the API later is not offered until you add it.
          </p>
          <div className="row">
            <button onClick={() => setChosen(offered.filter((o) => !o.unsupported).map((o) => o.id))}>
              Select all
            </button>
            <button onClick={() => setChosen([])}>Select none</button>
          </div>
          {offered.map((o, i) => (
            <label key={`${o.id} ${i}`}>
              <input
                type="checkbox"
                disabled={Boolean(o.unsupported)}
                checked={chosen.includes(o.id)}
                onChange={() => setChosen(chosen.includes(o.id) ? chosen.filter((x) => x !== o.id) : [...chosen, o.id])}
              />{" "}
              <strong>{o.id}</strong> <span className="muted">{o.method} {o.path}</span>{" "}
              {o.unsupported ? <span className="muted">({o.unsupported})</span> : o.summary}
            </label>
          ))}
        </>
      )}

      {step === 2 && (
        <>
          <p className="muted">
            A model reads these descriptions, and the parameter texts below them, which come from the document. Say how
            sensitive each answer is.
          </p>
          {picked.map((o) => {
            const words = wordsFor(o)
            return (
              <fieldset key={o.id} aria-label={o.id}>
                <legend>{o.id}</legend>
                <label>
                  Description{" "}
                  <input
                    size={60}
                    maxLength={500}
                    value={words.description}
                    onChange={(e) => setSaid({ ...said, [o.id]: { ...words, description: e.target.value } })}
                  />
                </label>{" "}
                <label>
                  Sensitivity{" "}
                  <select
                    value={words.classification}
                    onChange={(e) =>
                      setSaid({ ...said, [o.id]: { ...words, classification: e.target.value as Classification } })}
                  >
                    {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
                  </select>
                </label>
                {o.method === "POST" && (
                  <div>
                    <p className="muted">
                      This one changes something: a person approves every call, and no amount above 1000 is ever let
                      through.
                    </p>
                    <label>
                      Money at stake{" "}
                      <select
                        value={words.amountParam ?? ""}
                        onChange={(e) =>
                          setSaid({
                            ...said,
                            [o.id]: {
                              description: words.description,
                              classification: words.classification,
                              ...(e.target.value ? { amountParam: e.target.value } : {})
                            }
                          })}
                      >
                        <option value="">none</option>
                        {o.parameters.filter((p) => p.required && (p.type === "number" || p.type === "integer")).map((
                          p
                        ) => <option key={p.name} value={p.name}>{p.name}</option>)}
                      </select>
                    </label>
                  </div>
                )}
                {o.parameters.map((p) => (
                  <div key={p.name} className="muted">
                    {p.name} ({p.type}
                    {p.required ? ", required" : ""}){p.description ? `: ${p.description}` : ""}
                  </div>
                ))}
              </fieldset>
            )
          })}
        </>
      )}

      {step === 3 && (
        <>
          <label>
            <input type="checkbox" checked={needsKey} onChange={(e) => setNeedsKey(e.target.checked)} />{" "}
            This API needs a subscription key
          </label>
          {needsKey && (
            <>
              <label>
                Header <input value={header} onChange={(e) => setHeader(e.target.value)} />
              </label>
              <label>
                Secret{" "}
                <select value={key} onChange={(e) => setSecret(e.target.value)}>
                  <option value="" disabled>choose a secret</option>
                  {usable.map((k) => <option key={k.secret} value={k.secret}>{k.secret}</option>)}
                </select>
              </label>
              {usable.length === 0 && (
                <p className="muted">
                  No secret may be sent to {host}. The platform owner adds one under apiKeys in scopes.json.
                </p>
              )}
            </>
          )}
        </>
      )}

      {step === 4 && (
        <dl>
          <div>
            <dt>Name</dt>
            <dd>{id}</dd>
          </div>
          <div>
            <dt>Base URL</dt>
            <dd>{baseUrl}</dd>
          </div>
          <div>
            <dt>Key</dt>
            <dd>{needsKey ? `${key} in ${header}` : "none"}</dd>
          </div>
          <div>
            <dt>Tools</dt>
            <dd>
              {picked.map((o) => (
                <div key={o.id}>
                  {o.method} {o.path}: {wordsFor(o).description} ({wordsFor(o).classification}
                  {o.method === "POST" ? ", approval on every call" : ""}
                  {wordsFor(o).amountParam ? `, amount in ${wordsFor(o).amountParam}` : ""})
                </div>
              ))}
            </dd>
          </div>
        </dl>
      )}

      {error && <p className="error">{error}</p>}
      <div className="row">
        <button onClick={() => (step === 0 ? onClose() : setStep(step - 1))}>{step === 0 ? "Cancel" : "Back"}</button>
        {step < STEPS.length - 1
          ? <button className="primary" disabled={!ready} onClick={() => setStep(step + 1)}>Next</button>
          : <button className="primary" onClick={() => void save()}>Save integration</button>}
      </div>
    </div>
  )
}
