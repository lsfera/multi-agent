import type { Me, User } from "@agent-platform/control-api/types"
import { Fragment, useEffect, useState } from "react"
import { api, type AuthConfig, hasToken, setToken } from "./api"
import { visibleViews } from "./nav"
import { finishLogin, isCallback, startLogin } from "./oidc"
import { formatRoute, parseRoute, type Route, routeFor, titleOf } from "./route"
import { usePoll } from "./usePoll"
import { AdminView } from "./views/AdminView"
import { AgentsView } from "./views/AgentsView"
import { ApproverView } from "./views/ApproverView"
import { CatalogView } from "./views/CatalogView"
import { ChatView } from "./views/ChatView"
import { HomeView } from "./views/HomeView"
import { IntegrationsView } from "./views/IntegrationsView"
import { JobsView } from "./views/JobsView"
import { KeysView } from "./views/KeysView"
import { RunsView } from "./views/RunsView"

/** Where to go back to after signing in with the organization's account, which leaves the console for a while. */
const RETURN_TO = "returnTo"

/** The page in the address bar, kept current as it changes. */
function useAddress() {
  const [route, setRoute] = useState(() => parseRoute(location.hash))
  useEffect(() => {
    const changed = () => setRoute(parseRoute(location.hash))
    addEventListener("hashchange", changed)
    return () => removeEventListener("hashchange", changed)
  }, [])
  return route
}

export function App() {
  const [me, setMe] = useState<Me>()
  const address = useAddress()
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
          const back = sessionStorage.getItem(RETURN_TO)
          sessionStorage.removeItem(RETURN_TO)
          if (back && parseRoute(back)) location.hash = back
          setMe(m)
        })
        .catch((e: Error) => {
          setToken(undefined)
          setCallbackError(e.message)
        })
        .finally(() => setChecking(false))
      return
    }
    if (!hasToken()) return
    api.me().then(setMe).catch(() => setToken(undefined)).finally(() => setChecking(false))
  }, [])

  const route = me && routeFor(me.user, address)
  useEffect(() => {
    document.title = titleOf(route)
  }, [route?.view, route?.run, route?.job])

  if (checking) return <p className="muted pad" role="status">Loading…</p>
  if (!me) return <Login error={callbackError} onLoggedIn={setMe} />
  return (
    <Shell
      me={me}
      route={route}
      onSignOut={() => {
        setToken(undefined)
        setMe(undefined)
      }}
    />
  )
}

const loadPending = () => api.approvals("pending")

/** How many approvals wait for this person, shown on the menu so they are seen from any page. */
function Waiting() {
  const pending = usePoll(loadPending, ["approvals"])
  const n = pending.data?.length ?? 0
  if (n === 0) return null
  return (
    <span className="count">
      {n}
      <span className="sr-only">{" waiting"}</span>
    </span>
  )
}

function Shell({ me, route, onSignOut }: { me: Me; route: Route | undefined; onSignOut: () => void }) {
  const tabs = visibleViews(me.user)
  const view = route?.view
  const wide = view === "chat" && route?.run !== undefined
  return (
    <div>
      <header>
        <strong>Agent platform</strong>
        <nav aria-label="Pages">
          {tabs.map((t, i) => (
            <Fragment key={t.id}>
              {i > 0 && tabs[i - 1]!.group !== t.group && <span className="nav-gap" aria-hidden="true" />}
              <a
                href={formatRoute({ view: t.id })}
                className={t.id === view ? "tab active" : "tab"}
                aria-current={t.id === view ? "page" : undefined}
              >
                {t.label}
                {t.id === "approver" && <Waiting />}
              </a>
            </Fragment>
          ))}
        </nav>
        <span className="muted">{me.user.displayName} · {me.user.tenant}</span>
        <button onClick={onSignOut}>Sign out</button>
      </header>
      <main className={wide ? "wide" : undefined}>
        {tabs.length === 0 && <p>Your account has no console role.</p>}
        {view === "home" && <HomeView user={me.user} />}
        {view === "approver" && <ApproverView />}
        {view === "operator" && <RunsView key={route?.run} run={route?.run} />}
        {view === "jobs" && <JobsView user={me.user} />}
        {view === "chat" && (
          <ChatView key={route?.run ?? route?.job} user={me.user} job={route?.job} run={route?.run} />
        )}
        {view === "agents" && <AgentsView />}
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
        <button
          className="primary"
          onClick={() => {
            // The organization's sign-in leaves the console: the page asked for is opened again on the way back.
            if (location.hash) sessionStorage.setItem(RETURN_TO, location.hash)
            void startLogin(config)
          }}
        >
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
