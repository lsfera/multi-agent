import type { JobView, NewJob } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { Missing } from "../ui"
import { usePoll } from "../usePoll"

type Overlap = NonNullable<NewJob["schedule"]>["overlap"]
const OVERLAPS: ReadonlyArray<Overlap> = ["skip", "buffer_one", "allow_all"]
const overlapOf = (o: string | undefined): Overlap => OVERLAPS.find((x) => x === o) ?? "skip"

const pairs = (o: Readonly<Record<string, string | number | boolean>>) =>
  Object.entries(o).map(([name, value]) => ({ name, value: String(value) }))

type Push = NonNullable<NewJob["push"]>
type FieldType = Push["input"][string]
const FIELD_TYPES: ReadonlyArray<FieldType> = ["string", "number", "boolean"]
const fieldTypeOf = (t: string): FieldType => FIELD_TYPES.find((x) => x === t) ?? "string"
type Repeat = "none" | "every" | "cron"
const repeatOf = (v: string): Repeat => v === "every" || v === "cron" ? v : "none"
const here = Intl.DateTimeFormat().resolvedOptions().timeZone

/** A new job, or `initial` changed: saving that makes a new release, which a manager admits again. */
export function NewJobForm({ initial, onClose }: { initial?: JobView; onClose: () => void }) {
  const view = usePoll(api.definitions, ["agents"])
  const [id, setId] = useState(initial?.id ?? "")
  const [name, setName] = useState(initial?.name ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [agentId, setAgentId] = useState(initial?.agentId ?? "")
  const [inputs, setInputs] = useState(initial ? pairs(initial.input) : [{ name: "question", value: "" }])
  const [expected, setExpected] = useState<Array<{ name: string; value: string }>>(
    initial?.test ? pairs(initial.test.expect) : []
  )
  const [manual, setManual] = useState(initial?.manual ?? true)
  const [repeat, setRepeat] = useState<Repeat>(
    initial?.schedule?.cron ? "cron" : initial?.schedule?.every ? "every" : "none"
  )
  const [every, setEvery] = useState(initial?.schedule?.every ?? "")
  const [cron, setCron] = useState(initial?.schedule?.cron ?? "")
  const [timezone, setTimezone] = useState(initial?.schedule?.timezone ?? here)
  const [overlap, setOverlap] = useState(overlapOf(initial?.schedule?.overlap))
  const [hook, setHook] = useState(initial?.push !== undefined)
  const [format, setFormat] = useState<Push["format"]>(initial?.push?.format ?? "stripe")
  const [eventType, setEventType] = useState(initial?.push?.eventType ?? "")
  const [secret, setSecret] = useState(initial?.push?.secret ?? "")
  const [fields, setFields] = useState<Array<{ name: string; type: FieldType }>>(
    initial?.push ? Object.entries(initial.push.input).map(([name, type]) => ({ name, type })) : []
  )
  const [rate, setRate] = useState(String(initial?.push?.ratePerMinute ?? 60))
  const [together, setTogether] = useState(String(initial?.push?.maxConcurrent ?? 5))
  const [error, setError] = useState<string>()

  const talks = view.data?.agents.some((a) => a.id === agentId && a.spec.conversation) === true
  const pick = (next: string) => {
    setAgentId(next)
    // What a person wants is said when they start a chat, so there is nothing to fill in here.
    const chats = view.data?.agents.some((a) => a.id === next && a.spec.conversation) === true
    if (chats && inputs.every((f) => !f.value)) setInputs([])
    if (chats) {
      setRepeat("none")
      setHook(false)
    }
  }
  const change = (at: number, over: Partial<{ name: string; value: string }>) =>
    setInputs(inputs.map((f, i) => i === at ? { ...f, ...over } : f))
  const expect = (at: number, over: Partial<{ name: string; value: string }>) =>
    setExpected(expected.map((f, i) => i === at ? { ...f, ...over } : f))
  const unique = (fields: ReadonlyArray<{ name: string }>) => {
    const names = fields.map((f) => f.name.trim())
    return names.every(Boolean) && new Set(names).size === names.length
  }
  const scheduled = repeat === "every" ? every !== "" : repeat === "cron" ? cron !== "" && timezone !== "" : false
  const hooked = hook && eventType !== "" && secret !== "" && unique(fields)
  const complete = id && name && agentId && (manual || scheduled || hooked) && (!hook || hooked) &&
    (repeat === "none" || scheduled) && unique(inputs) && unique(expected)

  const save = async () => {
    try {
      await (initial ? api.updateJob : api.createJob)({
        id,
        name,
        ...(description ? { description } : {}),
        agentId,
        input: Object.fromEntries(inputs.map((f) => [f.name.trim(), f.value])),
        manual,
        ...(repeat === "every" ? { schedule: { every, overlap } } : {}),
        ...(repeat === "cron" ? { schedule: { cron, timezone, overlap } } : {}),
        ...(hook
          ? {
            push: {
              format,
              eventType,
              secret,
              input: Object.fromEntries(fields.map((f) => [f.name.trim(), f.type])),
              ratePerMinute: Number(rate),
              maxConcurrent: Number(together)
            }
          }
          : {}),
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
    <div className="card" aria-label={initial ? `edit job ${initial.id}` : "new job"}>
      {initial && (
        <p className="muted">
          Saving makes a new release: the job leaves the catalog, and its schedule stops, until a manager admits it
          again.
        </p>
      )}
      <label>
        Id{" "}
        <input
          value={id}
          placeholder="daily-stock"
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
          Repeat{" "}
          <select value={repeat} onChange={(e) => setRepeat(repeatOf(e.target.value))}>
            <option value="none">never</option>
            <option value="every">every so often</option>
            <option value="cron">at set times (cron)</option>
          </select>
        </label>
      )}
      {repeat === "every" && (
        <label>
          Every <input value={every} placeholder="1h, 1d" onChange={(e) => setEvery(e.target.value)} />
        </label>
      )}
      {repeat === "cron" && (
        <div className="row">
          <label>
            At{" "}
            <input
              value={cron}
              placeholder="0 9 * * 1-5"
              aria-label="cron line"
              onChange={(e) => setCron(e.target.value)}
            />
          </label>
          <label>
            in <input value={timezone} aria-label="timezone" onChange={(e) => setTimezone(e.target.value)} />
          </label>
          <span className="muted">minute hour day month weekday, for example 0 9 * * 1-5: weekdays at 9</span>
        </div>
      )}
      {repeat !== "none" && (
        <label>
          If the last run is still going{" "}
          <select value={overlap} onChange={(e) => setOverlap(overlapOf(e.target.value))}>
            <option value="skip">skip this one</option>
            <option value="buffer_one">start one afterwards</option>
            <option value="allow_all">run them together</option>
          </select>
        </label>
      )}
      {!talks && (
        <label>
          <input type="checkbox" checked={hook} onChange={() => setHook(!hook)} /> Started by a webhook
        </label>
      )}
      {hook && (
        <fieldset aria-label="webhook">
          <legend>Webhook</legend>
          <p className="muted">
            Events go to <code>POST /hooks/{id || "<id>"}</code>{" "}
            on the webhook port (8788 unless changed), once a manager admits the job. Every write in such a run waits
            for a person.
          </p>
          <label>
            Sent by{" "}
            <select value={format} onChange={(e) => setFormat(e.target.value === "stripe" ? "stripe" : "cloudevents")}>
              <option value="stripe">Stripe (Stripe-Signature)</option>
              <option value="cloudevents">another system (signed CloudEvents)</option>
            </select>
          </label>
          <label>
            Event type{" "}
            <input
              value={eventType}
              placeholder={format === "stripe" ? "checkout.session.completed" : "com.example.ticket.created"}
              onChange={(e) => setEventType(e.target.value)}
            />
          </label>
          <label>
            Checked with the secret{" "}
            <select value={secret} onChange={(e) => setSecret(e.target.value)}>
              <option value="">choose</option>
              {view.data?.hookSecrets.map((h) => <option key={h} value={h}>{h}</option>)}
            </select>
          </label>
          {view.data?.hookSecrets.length === 0 && (
            <p className="muted">This tenant has no webhook secrets: they are listed in scopes.json (hookSecrets).</p>
          )}
          <p className="muted">
            Fields the run is given, from{" "}
            {format === "stripe" ? "the event's data.object" : "the event's data"}. Anything else in the event is
            dropped, and an event without one of them is refused.
          </p>
          {fields.map((f, i) => (
            <div className="row" key={i}>
              <input
                aria-label={`event field ${i + 1} name`}
                value={f.name}
                onChange={(e) => setFields(fields.map((x, j) => j === i ? { ...x, name: e.target.value } : x))}
              />
              <select
                aria-label={`event field ${i + 1} type`}
                value={f.type}
                onChange={(e) =>
                  setFields(fields.map((x, j) => j === i ? { ...x, type: fieldTypeOf(e.target.value) } : x))}
              >
                {FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <button onClick={() => setFields(fields.filter((_, j) => j !== i))}>Remove</button>
            </div>
          ))}
          <button onClick={() => setFields([...fields, { name: "", type: "string" }])}>Add event field</button>
          <div className="row">
            <label>
              At most <input value={rate} aria-label="events a minute" onChange={(e) => setRate(e.target.value)} />{" "}
              events a minute
            </label>
            <label>
              and <input value={together} aria-label="runs at once" onChange={(e) => setTogether(e.target.value)} />
              {" "}
              runs at once
            </label>
          </div>
        </fieldset>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row wrapping">
        <button className="primary" disabled={!complete} onClick={() => void save()}>
          {initial ? "Save changes" : "Save job"}
        </button>
        <button onClick={onClose}>Cancel</button>
        <Missing
          items={[
            !id && "an id",
            !name && "a name",
            !agentId && "an agent",
            !manual && repeat === "none" && !hook && "a way to start it (by hand, a schedule or a webhook)",
            repeat === "every" && every === "" && "how often it repeats",
            repeat === "cron" && cron === "" && "a cron line",
            repeat === "cron" && timezone === "" && "a timezone",
            hook && eventType === "" && "the event type",
            hook && secret === "" && "the webhook's secret",
            hook && !unique(fields) && "a different name for each event field",
            !unique(inputs) && "a different name for each input",
            !unique(expected) && "a different name for each expected field"
          ]}
        />
      </div>
    </div>
  )
}
