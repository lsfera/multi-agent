import type { ConfigView, PluginToolInfo, PluginView } from "@agent-platform/control-api/types"
import { useState } from "react"
import { api } from "../api"
import { usePoll } from "../usePoll"

const statusOf = (p: PluginView): { text: string; badge: string } => {
  const g = p.grant
  if (!g) return { text: "not installed", badge: "" }
  if (g.desired === "removed") return { text: g.phase === "failed" ? "removal failed" : "removing", badge: "pending" }
  if (g.phase === "failed") return { text: "install failed", badge: "failed" }
  if (p.stale) return { text: "changed since granted", badge: "pending" }
  if (g.phase !== "ready") return { text: "installing", badge: "installing" }
  return g.healthy === false ? { text: "not answering", badge: "failed" } : { text: "installed", badge: "ready" }
}

export function CatalogView() {
  const plugins = usePoll(api.plugins, ["plugins", "agents"])
  return (
    <section>
      <h2>Catalog</h2>
      <p className="muted">
        MCP servers this platform can run or reach. Nothing is installed or called until a tenant administrator has
        reviewed an entry and granted it.
      </p>
      {plugins.error && <p className="error">{plugins.error}</p>}
      {plugins.data?.length === 0 && <p className="muted">The catalog is empty.</p>}
      {plugins.data?.map((p) => <PluginCard key={p.id} plugin={p} onChanged={() => void plugins.refresh()} />)}
    </section>
  )
}

function PluginCard({ plugin, onChanged }: { plugin: PluginView; onChanged: () => void }) {
  const [installing, setInstalling] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [error, setError] = useState<string>()
  const { grant } = plugin
  const status = statusOf(plugin)
  const installed = grant?.desired === "installed"
  const offerInstall = plugin.canGrant && (!installed || plugin.stale || grant.phase === "failed")
  const remove = async () => {
    if (!confirmRemove) return setConfirmRemove(true)
    setConfirmRemove(false)
    try {
      await api.removePlugin(plugin.id)
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="card" aria-label={`server ${plugin.id}`}>
      <div>
        <strong>{plugin.title}</strong> <span className="muted">{plugin.publisher} · {plugin.version}</span>{" "}
        <span className={`badge badge-${status.badge}`}>{status.text}</span>
      </div>
      <div className="muted">{plugin.description}</div>
      <div className="muted">
        Used by: {plugin.usedBy.join(", ") || "no agent yet"}
        {grant && ` · granted by ${grant.grantedBy}: ${grant.reason}`}
      </div>
      {grant && grant.steps.length > 0 && grant.phase !== "pending" && (
        <ul className="checks" aria-label="install steps">{grant.steps.map((s) => <li key={s}>{s}</li>)}</ul>
      )}
      {grant?.detail && <p className="error">{grant.detail}</p>}
      {installed && grant.phase === "pending" && !plugin.hosted && (
        <p className="muted">Waiting for the installer (pnpm --filter @agent-platform/installer serve).</p>
      )}
      <div className="row">
        {offerInstall && !installing && (
          <button className="primary" onClick={() => setInstalling(true)}>Review and install</button>
        )}
        {plugin.canGrant && grant && (installed || grant.phase === "failed") && (
          <button className="danger" onClick={() => void remove()}>
            {confirmRemove ? "Click again to remove this server" : "Remove"}
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {installing && offerInstall && (
        <InstallSteps
          plugin={plugin}
          onClose={() => {
            setInstalling(false)
            onChanged()
          }}
        />
      )}
      {plugin.canGrant && installed && grant.phase === "ready" && !plugin.stale && plugin.tools
        .filter((t) => grant.tools.includes(t.name))
        .map((t) => <TryTool key={t.name} id={plugin.id} tool={t} />)}
    </div>
  )
}

const STEPS = ["Review", "Connect", "Tools", "Grant"] as const

function InstallSteps({ plugin, onClose }: { plugin: PluginView; onClose: () => void }) {
  const [step, setStep] = useState(0)
  const [tools, setTools] = useState(plugin.tools.map((t) => t.name))
  const [reason, setReason] = useState("")
  const [error, setError] = useState<string>()
  const config = usePoll(api.config, ["config"])
  const slots = tenantSlots(config.data, plugin)
  const connected = slots.every((s) => s.effective)
  const install = async () => {
    try {
      await api.grantPlugin(plugin.id, { entryHash: plugin.hash, tools, reason })
      onClose()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const bind = async (slot: string, secret: string) => {
    try {
      await api.bind({ level: "tenant", scopeId: "", slot, secret, allowOverride: false })
      await config.refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="card" aria-label="install">
      <ol className="steps">
        {STEPS.map((name, i) => <li key={name} aria-current={i === step ? "step" : undefined}>{name}</li>)}
      </ol>
      {step === 0 && (
        <dl>
          {plugin.hosted
            ? (
              <div>
                <dt>Address</dt>
                <dd>{plugin.hosted.url} (run by its publisher: nothing is installed)</dd>
              </div>
            )
            : (
              <div>
                <dt>Image</dt>
                <dd>{plugin.image}</dd>
              </div>
            )}
          <div>
            <dt>Source</dt>
            <dd>{plugin.source} · {plugin.license}</dd>
          </div>
          <div>
            <dt>Secrets it needs</dt>
            <dd>{plugin.secrets.map((s) => s.description).join(" ") || "none"}</dd>
          </div>
          <div>
            <dt>Assessment</dt>
            <dd>{plugin.assessment.map((a) => <div key={a}>{a}</div>)}</dd>
          </div>
        </dl>
      )}
      {step === 1 && (
        <>
          <p className="muted">
            Pick each secret by name. Values are never shown;{" "}
            {plugin.hosted ? "the worker sends the key when it connects." : "the installer reads them."}
          </p>
          {slots.map((s) => (
            <label key={s.slot}>
              {s.slot}{" "}
              <select
                aria-label={s.slot}
                value={s.effective?.secret ?? ""}
                disabled={!s.canSet}
                onChange={(e) => void bind(s.slot, e.target.value)}
              >
                <option value="" disabled>choose a secret</option>
                {[...new Set([...(config.data?.secrets ?? []), ...(s.effective ? [s.effective.secret] : [])])].map((
                  n
                ) => <option key={n} value={n}>{n}</option>)}
              </select>{" "}
              {s.effective && <span className="muted">set at {s.effective.level} level</span>}
            </label>
          ))}
          {slots.length === 0 && <p className="muted">This server needs no secret.</p>}
        </>
      )}
      {step === 2 && (
        <>
          <p className="muted">Agents can only use the tools ticked here. All of them only read.</p>
          {plugin.tools.map((t) => (
            <label key={t.name}>
              <input
                type="checkbox"
                checked={tools.includes(t.name)}
                onChange={() =>
                  setTools(tools.includes(t.name) ? tools.filter((x) => x !== t.name) : [...tools, t.name])}
              />{" "}
              <strong>{t.name}</strong>: {t.description}{" "}
              <span className="muted">({t.classification}, needs {t.capability})</span>
            </label>
          ))}
        </>
      )}
      {step === 3 && (
        <>
          <p className="muted">
            Granting runs this third-party server for your tenant. It is recorded with your name and reason.
          </p>
          <input
            placeholder="Why this server, and what you checked"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button onClick={() => (step === 0 ? onClose() : setStep(step - 1))}>{step === 0 ? "Cancel" : "Back"}</button>
        {step < 3 && (
          <button
            className="primary"
            disabled={(step === 1 && !connected) || (step === 2 && tools.length === 0)}
            onClick={() => setStep(step + 1)}
          >
            Next
          </button>
        )}
        {step === 3 && (
          <button className="primary" disabled={!reason.trim()} onClick={() => void install()}>
            Grant and install
          </button>
        )}
      </div>
    </div>
  )
}

/** The server's secret slots as the tenant sees them. */
function tenantSlots(config: ConfigView | undefined, plugin: PluginView) {
  const tenant = config?.scopes.find((s) => s.level === "tenant")
  return plugin.secrets.map((x) => tenant?.slots.find((s) => s.slot === x.slot) ?? { slot: x.slot, canSet: false })
}

function TryTool({ id, tool }: { id: string; tool: PluginToolInfo }) {
  const [args, setArgs] = useState<Record<string, string>>({})
  const [out, setOut] = useState<string>()
  const run = async () => {
    const typed = Object.fromEntries(
      Object.entries(tool.parameters).flatMap(([name, p]) => {
        const v = args[name]
        if (v === undefined || v === "") return []
        return [[name, p.type === "number" ? Number(v) : p.type === "boolean" ? v === "true" : v]]
      })
    )
    try {
      setOut(JSON.stringify((await api.tryPlugin(id, tool.name, typed)).result, null, 2))
    } catch (e) {
      setOut((e as Error).message)
    }
  }
  return (
    <form
      aria-label={`try ${tool.name}`}
      onSubmit={(e) => {
        e.preventDefault()
        void run()
      }}
    >
      <div className="row">
        <strong>{tool.name}</strong>
        {Object.entries(tool.parameters).map(([name, p]) => (
          <input
            key={name}
            aria-label={name}
            placeholder={p.description ?? name}
            value={args[name] ?? ""}
            onChange={(e) => setArgs({ ...args, [name]: e.target.value })}
          />
        ))}
        <button type="submit">Try it</button>
      </div>
      {out && <pre>{out}</pre>}
    </form>
  )
}
