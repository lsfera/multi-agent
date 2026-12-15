import type { ApiPreview, Classification, IntegrationsView as View } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { short } from "../short"
import { ConfirmButton, Loading } from "../ui"
import { usePoll } from "../usePoll"
import { type BodyField, defaultChoices, type FieldChoice, keepOf, payloadOf, type Scale } from "./bodyChoices"

export function IntegrationsView() {
  const view = usePoll(api.integrations, ["integrations"])
  const [adding, setAdding] = useState(false)
  return (
    <section>
      <h2>APIs</h2>
      <p className="muted">
        REST APIs turned into agent tools from their OpenAPI document. Agents get them through the generic worker, which
        calls only the operations listed here. One that changes something (anything but a GET) is asked for approval on
        every call.
      </p>
      {view.error && <p className="error">{view.error}</p>}
      {!view.data && !view.error && <Loading />}
      {view.data?.integrations.length === 0 && (
        <p className="muted">
          No API integrations yet.
          {view.data.canCreate ? " Start with its OpenAPI 3 document in JSON: paste it or choose the file." : ""}
        </p>
      )}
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
  const [error, setError] = useState<string>()
  const remove = async () => {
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
        {!i.subscription
          ? "No key"
          : i.subscription.scheme
          ? `Key ${i.subscription.secret} as Authorization: ${i.subscription.scheme}`
          : `Key ${i.subscription.secret} in ${i.subscription.header}`}
      </div>
      {!i.keyPermitted && <p className="error">This key may no longer be sent to this host.</p>}
      <ul>
        {i.tools.map((t) => (
          <li key={t.name}>
            <strong>{t.name}</strong>: {t.description}{" "}
            <span className="muted">
              ({t.classification}
              {t.method !== undefined && t.method !== "GET" ? `, ${t.method}, changes something` : ""}
              {t.amountParam ? `, amount in ${t.amountParam}` : ""}
              {t.encoding === "form" ? ", form encoded" : ""})
            </span>
            {(t.fixed?.length ?? 0) > 0 && (
              <div className="muted">
                Fixed: {t.fixed!.map((x) => `${x.field} = ${String(x.value)}`).join(", ")}
              </div>
            )}
            {t.parameters.some((p) => p.field || p.scale) && (
              <div className="muted">
                Gives:{" "}
                {t.parameters.filter((p) => p.in === "body").map((p) =>
                  `${p.name}${p.field ? ` → ${p.field}` : ""}${p.scale ? ` (×${p.scale})` : ""}`
                ).join(", ")}
              </div>
            )}
            {t.keep && <div className="muted">Keeps from the answer: {t.keep.join(", ")}</div>}
          </li>
        ))}
      </ul>
      {canDelete && (
        <div className="row">
          <ConfirmButton label="Delete" confirm="Click again to delete this integration" onConfirm={remove} />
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
  /** Each body value: offered under a name, fixed, or left out. */
  body: Record<string, FieldChoice>
  /** The answer fields kept, as typed. Empty: all of it. */
  keep: string
}

type Operation = ApiPreview["operations"][number]
const isWrite = (o: Pick<Operation, "method">) => o.method !== "GET"
type Scheme = "" | "bearer" | "basic"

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
  const [scheme, setScheme] = useState<Scheme>("")
  const [secret, setSecret] = useState("")
  const [error, setError] = useState<string>()

  const host = hostOf(baseUrl)
  const usable = keys.filter((k) => k.hosts.includes(host))
  // A secret picked for another host does not carry over when the address changes.
  const key = usable.some((k) => k.secret === secret) ? secret : ""
  const offered = read?.preview.operations ?? []
  const picked = offered.filter((o) => chosen.includes(o.id))
  const wordsFor = (o: Operation): Said =>
    said[o.id] ?? {
      description: o.summary || `${o.method} ${o.path}`,
      classification: "confidential",
      body: defaultChoices(o.fields ?? []),
      keep: ""
    }
  const change = (o: Operation, over: Partial<Said>) => setSaid({ ...said, [o.id]: { ...wordsFor(o), ...over } })
  const bodyOf = (o: Operation) => o.fields ? payloadOf(o.fields, wordsFor(o).body) : undefined
  /** The numbers the agent must give: what policy can read as the money at stake. */
  const amounts = (o: Operation) => {
    const body = bodyOf(o)
    const offered = body && "arguments" in body
      ? body.arguments.filter((a) => {
        const f = o.fields?.find((x) => x.field === a.field)
        return f && (f.type === "number" || f.type === "integer") && (a.required || f.required)
      }).map((a) => a.name)
      : []
    const others = o.parameters.filter((p) =>
      p.in !== "body" && p.required && (p.type === "number" || p.type === "integer")
    ).map((p) => p.name)
    return [...others, ...offered]
  }
  const problems = picked.flatMap((o) => {
    const body = bodyOf(o)
    return body && "problem" in body ? [`${o.id}: ${body.problem}`] : []
  })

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
        operations: picked.map((o) => {
          const { description, classification, amountParam, keep } = wordsFor(o)
          const body = bodyOf(o)
          const kept = keepOf(keep)
          return {
            id: o.id,
            description,
            classification,
            ...(amountParam ? { amountParam } : {}),
            ...(body && "arguments" in body ? body : {}),
            ...(kept.length > 0 ? { keep: kept } : {})
          }
        }),
        ...(needsKey
          ? { subscription: { header: scheme ? "Authorization" : header, secret: key, ...(scheme ? { scheme } : {}) } }
          : {})
      })
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const ready = [
    Boolean(read && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) && host),
    picked.length > 0,
    picked.every((o) => wordsFor(o).description.trim()) && problems.length === 0,
    !needsKey || Boolean((scheme || header.trim()) && key),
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
                    onChange={(e) => change(o, { description: e.target.value })}
                  />
                </label>{" "}
                <label>
                  Sensitivity{" "}
                  <select
                    value={words.classification}
                    onChange={(e) => change(o, { classification: e.target.value as Classification })}
                  >
                    {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
                  </select>
                </label>
                {isWrite(o) && (
                  <div>
                    <p className="muted">
                      This one changes something ({o.method}): a person approves every call, and no amount above 1000 is
                      ever let through.
                    </p>
                    <label>
                      Money at stake{" "}
                      <select
                        aria-label={`money at stake in ${o.id}`}
                        value={words.amountParam ?? ""}
                        onChange={(e) => {
                          const { amountParam: _, ...rest } = words
                          setSaid({ ...said, [o.id]: e.target.value ? { ...rest, amountParam: e.target.value } : rest })
                        }}
                      >
                        <option value="">none</option>
                        {amounts(o).map((name) => <option key={name} value={name}>{name}</option>)}
                      </select>
                    </label>
                  </div>
                )}
                {o.parameters.filter((p) => p.in !== "body").map((p) => (
                  <div key={p.name} className="muted">
                    {p.name} ({p.in}, {p.type}
                    {p.required ? ", required" : ""}){p.description ? `: ${p.description}` : ""}
                  </div>
                ))}
                {o.fields && (
                  <BodyChoices
                    operation={o}
                    fields={o.fields}
                    choices={words.body}
                    onChange={(body) => change(o, { body })}
                  />
                )}
                <label>
                  Keep only these fields of the answer{" "}
                  <input
                    aria-label={`answer fields kept by ${o.id}`}
                    size={40}
                    placeholder="all of it (or, say: id, url, status)"
                    value={words.keep}
                    onChange={(e) => change(o, { keep: e.target.value })}
                  />
                </label>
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
                Sent as{" "}
                <select
                  aria-label="how the key is sent"
                  value={scheme}
                  onChange={(e) => setScheme(e.target.value as Scheme)}
                >
                  <option value="">a header of its own</option>
                  <option value="bearer">Authorization: Bearer (Stripe and most others)</option>
                  <option value="basic">Authorization: Basic, the key as user</option>
                </select>
              </label>
              {!scheme && (
                <label>
                  Header <input value={header} onChange={(e) => setHeader(e.target.value)} />
                </label>
              )}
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
            <dd>{needsKey ? `${key} ${scheme ? `as Authorization: ${scheme}` : `in ${header}`}` : "none"}</dd>
          </div>
          <div>
            <dt>Tools</dt>
            <dd>
              {picked.map((o) => (
                <div key={o.id}>
                  {o.method} {o.path}: {wordsFor(o).description} ({wordsFor(o).classification}
                  {isWrite(o) ? ", approval on every call" : ""}
                  {wordsFor(o).amountParam ? `, amount in ${wordsFor(o).amountParam}` : ""}
                  {summaryOf(bodyOf(o))})
                </div>
              ))}
            </dd>
          </div>
        </dl>
      )}

      {step === 2 && problems.map((p) => <p key={p} className="error">{p}</p>)}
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

const summaryOf = (body: ReturnType<typeof payloadOf> | undefined) =>
  body && "arguments" in body ? `, gives ${body.arguments.length} values, fixes ${body.fixed.length}` : ""

const SCALES: Array<[Scale | "", string]> = [
  ["", "as it is"],
  [100, "units, sent ×100 (cents)"],
  [10, "units, sent ×10"],
  [1000, "units, sent ×1000"]
]

/**
 * Each value of a body: offered to the agent under a flat name, fixed for every call, or left out. The ones in use and
 * the ones the API needs come first; the rest are behind "all values".
 */
function BodyChoices(
  { operation: o, fields, choices, onChange }: {
    operation: Operation
    fields: readonly BodyField[]
    choices: Record<string, FieldChoice>
    onChange: (next: Record<string, FieldChoice>) => void
  }
) {
  const [all, setAll] = useState(fields.length <= 20)
  const set = (field: string, over: Partial<FieldChoice>) =>
    onChange({ ...choices, [field]: { ...choices[field]!, ...over } })
  const shown = all ? fields : fields.filter((f) => f.required || choices[f.field]?.use !== "left")
  return (
    <div aria-label={`body of ${o.id}`}>
      <p className="muted">
        The body ({o.encoding === "form" ? "form encoded" : "JSON"}): offer a value to the agent under a short name, fix
        it for every call, or leave it out. The agent never sees fixed values.
      </p>
      {shown.map((f) => {
        const c = choices[f.field]!
        const numeric = f.type === "number" || f.type === "integer"
        return (
          <div key={f.field} className="row wrapping">
            <code title={f.description}>{f.field}</code>
            <span className="muted">
              {f.type}
              {f.required ? ", needed" : f.neededWith ? `, needed with ${f.neededWith}` : ""}
            </span>
            <select
              aria-label={`use of ${f.field}`}
              value={c.use}
              onChange={(e) => set(f.field, { use: e.target.value as FieldChoice["use"] })}
            >
              <option value="offered">offered as</option>
              <option value="fixed">fixed to</option>
              <option value="left">left out</option>
            </select>
            {c.use === "offered" && (
              <>
                <input
                  aria-label={`name of ${f.field}`}
                  size={14}
                  value={c.name}
                  onChange={(e) => set(f.field, { name: e.target.value })}
                />
                <label>
                  <input
                    type="checkbox"
                    aria-label={`${f.field} required`}
                    checked={c.required || f.required}
                    disabled={f.required}
                    onChange={(e) => set(f.field, { required: e.target.checked })}
                  />{" "}
                  required
                </label>
                {numeric && (
                  <select
                    aria-label={`scale of ${f.field}`}
                    value={c.scale ?? ""}
                    onChange={(e) => {
                      const { scale: _, ...rest } = c
                      onChange({
                        ...choices,
                        [f.field]: e.target.value ? { ...rest, scale: Number(e.target.value) as Scale } : rest
                      })
                    }}
                  >
                    {SCALES.map(([v, text]) => <option key={text} value={v}>{text}</option>)}
                  </select>
                )}
              </>
            )}
            {c.use === "fixed" && (
              f.enum
                ? (
                  <select
                    aria-label={`value of ${f.field}`}
                    value={c.value}
                    onChange={(e) => set(f.field, { value: e.target.value })}
                  >
                    <option value="" disabled>choose</option>
                    {f.enum.map((v) => <option key={v} value={v}>{v}</option>)}
                  </select>
                )
                : (
                  <input
                    aria-label={`value of ${f.field}`}
                    size={24}
                    value={c.value}
                    placeholder={f.type === "boolean" ? "true or false" : f.type}
                    onChange={(e) => set(f.field, { value: e.target.value })}
                  />
                )
            )}
          </div>
        )
      })}
      <div className="row">
        {!all && <button onClick={() => setAll(true)}>All {fields.length} values</button>}
        <button
          onClick={() =>
            onChange(Object.fromEntries(
              Object.entries(choices).map(([field, c]) => {
                const needed = fields.find((f) => f.field === field)?.required
                return [field, c.use === "offered" && !needed ? { ...c, use: "left" as const } : c]
              })
            ))}
        >
          Offer only what is needed
        </button>
      </div>
    </div>
  )
}
