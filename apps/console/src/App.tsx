import { useEffect, useState } from "react";
import { api, hasToken, setToken } from "./api";
import { visibleViews, type ViewId } from "./nav";
import { ApproverView } from "./views/ApproverView";
import { OperatorView } from "./views/OperatorView";
import { AdminView } from "./views/AdminView";
import type { Me, User } from "@agent-platform/control-api/types";

export function App() {
  const [me, setMe] = useState<Me>();
  const [view, setView] = useState<ViewId>();
  const [checking, setChecking] = useState(hasToken());

  useEffect(() => {
    if (!hasToken()) return;
    api.me().then((m) => { setMe(m); setView(visibleViews(m.user)[0]?.id); }).catch(() => setToken(undefined)).finally(() => setChecking(false));
  }, []);

  if (checking) return <p className="muted pad">Loading</p>;
  if (!me) return <Login onLoggedIn={(m) => { setMe(m); setView(visibleViews(m.user)[0]?.id); }} />;

  const tabs = visibleViews(me.user);
  return (
    <div>
      <header>
        <strong>Agent platform</strong>
        <nav>{tabs.map((t) => (<button key={t.id} className={t.id === view ? "tab active" : "tab"} onClick={() => setView(t.id)}>{t.label}</button>))}</nav>
        <span className="muted">{me.user.displayName} · {me.user.tenant}</span>
        <button onClick={() => { setToken(undefined); setMe(undefined); }}>Sign out</button>
      </header>
      <main>
        {tabs.length === 0 && <p>Your account has no console role.</p>}
        {view === "approver" && <ApproverView />}
        {view === "operator" && <OperatorView />}
        {view === "admin" && <AdminView />}
      </main>
    </div>
  );
}

function Login({ onLoggedIn }: { onLoggedIn: (m: Me) => void }) {
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => { api.devUsers().then(setUsers).catch((e: Error) => setError(e.message)); }, []);
  const login = async (id: string) => {
    const { token } = await api.devLogin(id);
    setToken(token);
    onLoggedIn(await api.me());
  };
  return (
    <div className="login card">
      <h2>Sign in (dev only)</h2>
      <p className="muted">Demo accounts. Real sign-in (OpenID Connect) replaces this.</p>
      {error && <p className="error">{error}</p>}
      {users.map((u) => (<button key={u.id} onClick={() => void login(u.id)}>{u.displayName} · {u.tenant}</button>))}
    </div>
  );
}
