import type { Me, User } from "@agent-platform/control-api/types"
import { useEffect, useState } from "react"
import { api, type AuthConfig, hasToken, setToken } from "./api"
import { type ViewId, visibleViews } from "./nav"
import { finishLogin, isCallback, startLogin } from "./oidc"
import { AdminView } from "./views/AdminView"
import { AgentsView } from "./views/AgentsView"
import { ApproverView } from "./views/ApproverView"
import { CatalogView } from "./views/CatalogView"
import { ChatView } from "./views/ChatView"
import { IntegrationsView } from "./views/IntegrationsView"
import { JobsView } from "./views/JobsView"
import { KeysView } from "./views/KeysView"
import { RunsView } from "./views/RunsView"

export function App() {
  const [me, setMe] = useState<Me>()
  const [view, setView] = useState<ViewId>()
  // The job someone asked to talk to from the jobs page.
  const [chatJob, setChatJob] = useState<string>()
  // A run someone just started elsewhere, such as a trial: shown in Runs, or in Chat when it talks.
  const [openRun, setOpenRun] = useState<string>()
  const showRun = (runId: string, chat: boolean) => {
    setOpenRun(runId)
    setView(chat ? "chat" : "operator")
  }
  const [checking, setChecking] = useState(hasToken())

  const [callbackError, setCallbackError] = useState<string>()
  useEffect(() => {
    if (isCallback()) {
      setChecking(true)
      api.authConfig()
        .then((cfg) => {
          if (cfg.mode !== "oidc") throw new Error("OpenID Connect is not configured")
          return finishLogin(cfg)
        })
        .then((token) => {
          setToken(token)
          return api.me()
        })
        .then((m) => {
          setMe(m)
          setView(visibleViews(m.user)[0]?.id)
        })
        .catch((e: Error) => {
          setToken(undefined)
          setCallbackError(e.message)
        })
        .finally(() => setChecking(false))
      return
    }
    if (!hasToken()) return
    api.me().then((m) => {
      setMe(m)
      setView(visibleViews(m.user)[0]?.id)
    }).catch(() => setToken(undefined)).finally(() => setChecking(false))
  }, [])

  if (checking) return <p className="muted pad">Loading</p>
  if (!me) {
    return (
      <Login
        error={callbackError}
        onLoggedIn={(m) => {
          setMe(m)
          setView(visibleViews(m.user)[0]?.id)
        }}
      />
    )
  }

  const tabs = visibleViews(me.user)
  return (
    <div>
      <header>
        <strong>Agent platform</strong>
        <nav>
          {tabs.map((t) => (
            <button
              key={t.id}
              className={t.id === view ? "tab active" : "tab"}
              onClick={() => {
                setChatJob(undefined)
                setOpenRun(undefined)
                setView(t.id)
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <span className="muted">{me.user.displayName} · {me.user.tenant}</span>
        <button
          onClick={() => {
            setToken(undefined)
            setMe(undefined)
          }}
        >
          Sign out
        </button>
      </header>
      <main className={view === "chat" ? "wide" : undefined}>
        {tabs.length === 0 && <p>Your account has no console role.</p>}
        {view === "approver" && <ApproverView />}
        {view === "operator" && <RunsView key={openRun} run={openRun} />}
        {view === "jobs" && (
          <JobsView
            user={me.user}
            onChat={(id) => {
              setChatJob(id)
              setView("chat")
            }}
            onOpenRun={showRun}
          />
        )}
        {view === "chat" && <ChatView key={openRun} user={me.user} job={chatJob} run={openRun} />}
        {view === "agents" && <AgentsView onOpenRun={showRun} />}
        {view === "catalog" && <CatalogView />}
        {view === "integrations" && <IntegrationsView />}
        {view === "keys" && <KeysView />}
        {view === "admin" && <AdminView />}
      </main>
    </div>
  )
}

function Login({ onLoggedIn, error: initialError }: { onLoggedIn: (m: Me) => void; error?: string }) {
  const [config, setConfig] = useState<AuthConfig>()
  const [users, setUsers] = useState<User[]>([])
  const [error, setError] = useState<string | undefined>(initialError)
  useEffect(() => {
    api.authConfig().then((c) => {
      setConfig(c)
      if (c.mode === "dev") return api.devUsers().then(setUsers)
    }).catch((e: Error) => setError(e.message))
  }, [])
  if (config?.mode === "oidc") {
    return (
      <div className="login card">
        <h2>Sign in</h2>
        {error && <p className="error">{error}</p>}
        <button className="primary" onClick={() => void startLogin(config)}>
          Sign in with your organization account
        </button>
      </div>
    )
  }
  const login = async (id: string) => {
    const { token } = await api.devLogin(id)
    setToken(token)
    onLoggedIn(await api.me())
  }
  return (
    <div className="login card">
      <h2>Sign in (dev only)</h2>
      <p className="muted">Demo accounts. Real sign-in (OpenID Connect) replaces this.</p>
      {error && <p className="error">{error}</p>}
      {users.map((u) => <button key={u.id} onClick={() => void login(u.id)}>{u.displayName} · {u.tenant}</button>)}
    </div>
  )
}
