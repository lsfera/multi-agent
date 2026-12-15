import type { ConfigView, ScopeView, SlotView } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { Loading } from "../ui"
import { usePoll } from "../usePoll"

const title = (
  s: ScopeView
) => (s.level === "tenant" ? "Tenant" : `${s.level === "team" ? "Team" : "Job"} ${s.scopeId}`)

export function KeysView() {
  const config = usePoll(api.config, ["config"])
  return (
    <section>
      <h2>Keys</h2>
      <p className="muted">
        Which secret pays for and unlocks what. The most specific setting wins, unless a wider one forbids override.
        Only names are shown; a job whose key changes has to be admitted again.
      </p>
      {config.error && <p className="error">{config.error}</p>}
      {!config.data && !config.error && <Loading />}
      {config.data?.scopes.map((s) => (
        <Scope
          key={`${s.level}/${s.scopeId}`}
          scope={s}
          config={config.data!}
          onChanged={() => void config.refresh()}
        />
      ))}
    </section>
  )
}

function Scope({ scope, config, onChanged }: { scope: ScopeView; config: ConfigView; onChanged: () => void }) {
  return (
    <div className="card" aria-label={title(scope)}>
      <strong>{title(scope)}</strong>
      <table>
        <thead>
          <tr>
            <th>Setting</th>
            <th>In force</th>
            <th>Set here</th>
          </tr>
        </thead>
        <tbody>
          {scope.slots.map((s) => (
            <Slot key={s.slot} scope={scope} slot={s} secrets={config.secrets} onChanged={onChanged} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Slot(
  { scope, slot, secrets, onChanged }: { scope: ScopeView; slot: SlotView; secrets: string[]; onChanged: () => void }
) {
  const [override, setOverride] = useState(slot.own?.allowOverride ?? true)
  const [error, setError] = useState<string>()
  const key = { level: scope.level, scopeId: scope.scopeId, slot: slot.slot }
  const act = async (f: () => Promise<unknown>) => {
    setError(undefined)
    try {
      await f()
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <tr aria-label={slot.slot}>
      <td>{slot.slot}</td>
      <td>
        {slot.effective
          ? (
            <>
              {slot.effective.secret} <span className="muted">from {slot.effective.level}</span>
            </>
          )
          : <span className="muted">nothing</span>}
      </td>
      <td>
        {slot.canSet
          ? (
            <span className="row">
              <select
                aria-label={`secret for ${slot.slot}`}
                value={slot.own?.secret ?? ""}
                onChange={(e) => void act(() => api.bind({ ...key, secret: e.target.value, allowOverride: override }))}
              >
                <option value="" disabled>inherit</option>
                {secrets.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
              <label className="muted">
                <input
                  type="checkbox"
                  checked={override}
                  onChange={(e) => {
                    setOverride(e.target.checked)
                    const own = slot.own
                    if (own) {
                      void act(() => api.bind({ ...key, secret: own.secret, allowOverride: e.target.checked }))
                    }
                  }}
                />{" "}
                narrower levels may override
              </label>
              {slot.own && <button onClick={() => void act(() => api.unbind(key))}>Remove</button>}
            </span>
          )
          : <span className="muted">{slot.own?.secret ?? "not yours to set"}</span>}
        {error && <p className="error">{error}</p>}
      </td>
    </tr>
  )
}
