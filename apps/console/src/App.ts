import type { User } from "@agent-platform/contracts"
import { MeSchema } from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html"
import { GetApprovals, GetAuthConfig, GetAway, GetDevUsers, GetMe } from "./api/queries"
import { ResumeSession, SignInAsDevUser, SignOut, StartOidcSignIn } from "./api/session"
import { type NavGroup, pageFor, pageHref, pageOf, titleOf, visiblePages } from "./nav"
import { AgentsPage } from "./pages/AgentsPage"
import { ApprovalsPage } from "./pages/ApprovalsPage"
import { CatalogPage } from "./pages/CatalogPage"
import { ChatPage } from "./pages/ChatPage"
import { DashboardPage } from "./pages/DashboardPage"
import { HomePage } from "./pages/HomePage"
import { InstallationPage } from "./pages/InstallationPage"
import { IntegrationsPage } from "./pages/IntegrationsPage"
import { JobsPage } from "./pages/JobsPage"
import { KeysPage } from "./pages/KeysPage"
import { PacksPage } from "./pages/PacksPage"
import { RunsPage } from "./pages/RunsPage"
import { SettingsPage } from "./pages/SettingsPage"
import { SkillsPage } from "./pages/SkillsPage"
import { AppRoute } from "./routes"
import { RunView } from "./run/RunView"
import { ThemePicker } from "./theme"
import { aria, Now, Problem } from "./ui"
import { moveText } from "./words"

/** Reads everything again, as the browser's own button does. */
const ReloadPage = Command.make(
  "console/ReloadPage",
  {},
  () => Effect.sync(() => window.location.reload()).pipe(Effect.as(Component.noop))
)

/** Says that what is on the page may be old, for as long as it is. */
const Away = Html.component({
  name: "Away",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Noop: {} }),
  queries: { away: { query: GetAway, args: () => ({}) } }
}).make({
  init: () => ({}),
  update: { Noop: ($) => $.model },
  // The place is always there, so that a screen reader reads out what comes into it.
  view: (h) =>
    h.div.attr("role", "status").children(
      Option.getOrElse(AsyncResult.value(h.queries.away), () => false) && h.p.class("notice").children(
        "The platform is not answering. What you see may be old: it is read again every few seconds, until there is an answer."
      )
    )
})

// ---- Signing in ----

const LoginMessage = UiSchema.TaggedEnum({
  ClickedDevUser: { userId: Schema.String },
  ClickedOrganizationSignIn: {},
  SucceededSignIn: { me: MeSchema },
  FailedSignIn: { reason: Schema.String },
  LeftForSignIn: {},
  ClickedRetry: {}
})
const LoginEvents = UiSchema.TaggedEnum({ SignedIn: { me: MeSchema } })

/** Demo accounts when the API runs without OpenID Connect; otherwise the organization's sign-in. */
const Login = Html.component({
  name: "Login",
  props: Schema.Struct({ error: Schema.NullOr(Schema.String), returnTo: Schema.String }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: LoginMessage,
  events: LoginEvents,
  queries: {
    config: { query: GetAuthConfig, args: () => ({}) },
    users: {
      query: GetDevUsers,
      args: ($) => AsyncResult.isSuccess($.queries.config) && $.queries.config.value.mode === "dev" ? {} : undefined
    }
  }
}).make({
  init: ($) => ({ error: $.props.error }),
  update: {
    ClickedDevUser: ($, { userId }) =>
      $.evolve({ error: null }).run(
        SignInAsDevUser.make({ userId }).pipe(Command.match({
          onSuccess: (me) => LoginMessage.SucceededSignIn({ me }),
          onFailure: (e) => LoginMessage.FailedSignIn({ reason: e.message })
        }))
      ),
    ClickedOrganizationSignIn: ($) => {
      const config = $.queries.config
      if (!AsyncResult.isSuccess(config) || config.value.mode !== "oidc") return $.model
      const { authorizationEndpoint, clientId, tokenEndpoint } = config.value
      return $.evolve({ error: null }).run(
        StartOidcSignIn.make({ authorizationEndpoint, clientId, tokenEndpoint, returnTo: $.props.returnTo }).pipe(
          Command.match({
            onSuccess: () => LoginMessage.LeftForSignIn(),
            onFailure: (e) => LoginMessage.FailedSignIn({ reason: e.message })
          })
        )
      )
    },
    SucceededSignIn: ($, { me }) => $.emit(LoginEvents.SignedIn({ me })),
    FailedSignIn: ($, { reason }) => $.evolve({ error: reason }),
    LeftForSignIn: ($) => $.model,
    ClickedRetry: ($) => $.run(ReloadPage.make())
  },
  view: (h, model) =>
    AsyncResult.match(h.queries.config, {
      onInitial: () => h.p.class("muted", "pad").attr("role", "status").children("Loading…"),
      onFailure: () =>
        h.main.class("login", "card").children(
          h.h1("Sign in"),
          Problem(h, "The platform cannot be reached. It may be starting, or your connection may be down."),
          h.button.class("primary").attr("type", "button").on("click", LoginMessage.ClickedRetry())
            .children("Try again")
        ),
      onSuccess: ({ value: config }) =>
        config.mode === "oidc"
          ? h.main.class("login", "card").children(
            h.h1("Sign in"),
            model.error !== null && Problem(h, model.error),
            h.button.class("primary")
              .disabled(h.isRunning(StartOidcSignIn))
              .on("click", LoginMessage.ClickedOrganizationSignIn())
              .children("Sign in with your organization account"),
            ThemePicker(h, { key: "theme" })
          )
          : h.main.class("login", "card").children(
            h.h1("Sign in (dev only)"),
            h.p.class("muted").children("Demo accounts. Real sign-in (OpenID Connect) replaces this."),
            model.error !== null && Problem(h, model.error),
            AsyncResult.isSuccess(h.queries.users)
              ? h.queries.users.value.map((u) =>
                h.button.key(u.id)
                  .disabled(h.isRunning(SignInAsDevUser))
                  .on("click", LoginMessage.ClickedDevUser({ userId: u.id }))
                  .children(`${u.displayName} · ${u.tenant}`)
              )
              : null,
            ThemePicker(h, { key: "theme" })
          )
    })
})

// ---- Signed in ----

const ShellMessage = UiSchema.TaggedEnum({
  ClickedSignOut: {},
  ClickedMenu: {},
  WentToPage: {},
  ClickedSkip: {},
  FocusedMain: {}
})
const Main = Html.ref("Main", "main")
const ShellEvents = UiSchema.TaggedEnum({ SignedOut: {} })

const canApprove = (user: User) => visiblePages(user).some((p) => p.id === "Approvals")

/** The menu and the page. Each signed-in session has its own query cache, so nothing read for one is shown to another. */
const Shell = Html.component({
  name: "Shell",
  props: Schema.Struct({ me: MeSchema, route: AppRoute }),
  /** Whether the menu is open on a narrow screen; a wide one always shows it. */
  model: Schema.Struct({ menu: Schema.Boolean }),
  message: ShellMessage,
  events: ShellEvents,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    // How many approvals wait for this person, shown on the menu so they are seen from any page.
    pending: {
      query: GetApprovals,
      args: ($) => canApprove($.props.me.user) ? { status: "pending" as const } : undefined
    }
  }
}).make({
  init: () => ({ menu: false }),
  update: {
    ClickedSignOut: ($) => $.emit(ShellEvents.SignedOut()),
    ClickedMenu: ($) => $.evolve({ menu: (open) => !open }),
    WentToPage: ($) => $.evolve({ menu: false }),
    ClickedSkip: ($) => $.run(HtmlCommand.focus(Main, () => ShellMessage.FocusedMain())),
    FocusedMain: ($) => $.model
  },
  head: ({ props }) => [Head.title(titleOf(pageFor(props.me.user, props.route)))],
  view: (h, model) => {
    const { user } = h.props.me
    const route = pageFor(user, h.props.route)
    const tabs = visiblePages(user)
    const current = route === undefined ? undefined : pageOf(route)
    const waiting = AsyncResult.isSuccess(h.queries.pending) ? h.queries.pending.value.length : 0
    const wide = route?._tag === "ChatRun"
    const { move } = Option.getOrElse(AsyncResult.value(h.queries.me), () => h.props.me)
    const groupTitle: Record<NavGroup, string> = { work: "Work", build: "Build", govern: "Govern" }
    const groups = (["work", "build", "govern"] as const)
      .map((g) => ({ group: g, items: tabs.filter((t) => t.group === g) }))
      .filter((g) => g.items.length > 0)
    return h.div.class("shell").children(
      // For a keyboard: past the menu, straight to the page. A button, since a link to an anchor would be a route here.
      h.button.class("skip").attr("type", "button").on("click", ShellMessage.ClickedSkip()).children("Skip the menu"),
      h.aside.class("sidebar", model.menu && "open").children(
        h.div.class("brand-row").children(
          h.strong.class("brand").children("Agent platform"),
          h.button.class("menu-button").attrs({
            type: "button",
            "aria-expanded": aria(model.menu),
            "aria-controls": "menu"
          }).on("click", ShellMessage.ClickedMenu()).children(
            "Menu",
            waiting > 0 && h.span.class("count").children(
              String(waiting),
              h.span.class("sr-only").children(waiting === 1 ? " approval waiting" : " approvals waiting")
            )
          )
        ),
        h.nav.attrs({ id: "menu", "aria-label": "Pages" }).children(
          groups.map((g) =>
            h.div.key(g.group).class("nav-group").children(
              h.span.class("nav-title").children(groupTitle[g.group]),
              g.items.map((t) =>
                h.a.key(t.id)
                  .attr("href", pageHref(t.id))
                  .class("tab", t.id === current && "active")
                  .attr("aria-current", t.id === current ? "page" : undefined)
                  .on("click", ShellMessage.WentToPage())
                  .children(
                    t.label,
                    t.id === "Approvals" && waiting > 0 &&
                      h.span.class("count").children(String(waiting), h.span.class("sr-only").children(" waiting"))
                  )
              )
            )
          )
        ),
        h.div.class("account").children(
          h.span.class("muted").children(`${user.displayName} · ${user.tenant}`),
          h.div.class("row").children(
            ThemePicker(h, { key: "theme" }),
            h.button.on("click", ShellMessage.ClickedSignOut()).children("Sign out")
          )
        )
      ),
      h.main.ref(Main).attr("tabindex", "-1").class(wide && "wide").children(
        Away(h, { key: "away" }),
        move !== undefined && h.p.class("notice").attr("role", "status").children(
          moveText(move.state),
          move.to !== undefined && [" ", h.a.attr("href", move.to).children("Go to its new address"), "."]
        ),
        tabs.length === 0 && h.p("Your account has no console role."),
        route === undefined ? null : AppRoute.match(route, {
          Root: () => null,
          NotFound: () => null,
          Home: () => HomePage(h, { key: "home", props: { user } }),
          Approvals: () => ApprovalsPage(h, { key: "approvals", props: { user } }),
          Runs: (r) => RunsPage(h, { key: `runs?${r.search.find ?? ""}`, props: { find: r.search.find ?? "" } }),
          Dashboard: (r) => DashboardPage(h, { key: "dashboard", props: { user, asked: r.search } }),
          Installation: (r) => InstallationPage(h, { key: "installation", props: { asked: r.search } }),
          Run: (r) => RunView(h, { key: `run:${r.params.id}`, props: { id: r.params.id } }),
          Chat: (r) =>
            ChatPage(h, { key: `chat?${r.search.job ?? ""}`, props: { user, job: r.search.job ?? null, run: null } }),
          ChatRun: (r) => ChatPage(h, { key: `chat:${r.params.id}`, props: { user, job: null, run: r.params.id } }),
          Apis: (r) =>
            IntegrationsPage(h, { key: `apis?${r.search.find ?? ""}`, props: { user, find: r.search.find ?? "" } }),
          Packs: () => PacksPage(h, { key: "packs", props: { user } }),
          Catalog: () => CatalogPage(h, { key: "catalog" }),
          Agents: (r) =>
            AgentsPage(h, { key: `agents?${r.search.find ?? ""}`, props: { user, find: r.search.find ?? "" } }),
          Skills: () => SkillsPage(h, { key: "skills" }),
          Jobs: (r) => JobsPage(h, { key: `jobs?${r.search.find ?? ""}`, props: { user, find: r.search.find ?? "" } }),
          Keys: () => KeysPage(h, { key: "keys" }),
          Settings: () => SettingsPage(h, { key: "settings" })
        })
      )
    )
  }
}).pipe(Component.provide(Query.layer(), { local: true }))

// ---- The root ----

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  SucceededResumeSession: { me: MeSchema },
  FailedResumeSession: {},
  SignedIn: { me: MeSchema },
  SignedOut: {}
})

/**
 * The console. It holds the route, which the Router delivers, and who is signed in. `resume`: a token was kept for
 * this tab, so who it belongs to is asked first. `signInError`: why the organization's sign-in did not finish.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute, resume: Schema.Boolean, signInError: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({
    route: AppRoute,
    me: Schema.NullOr(MeSchema),
    checking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    sessions: Schema.Number
  }),
  message: AppMessage
}).make({
  init: ($) => {
    const first = $.set({
      route: $.props.route,
      me: null,
      checking: $.props.resume,
      error: $.props.signInError,
      sessions: 0
    })
    return $.props.resume
      ? first.run(
        ResumeSession.make().pipe(Command.match({
          onSuccess: (me) => AppMessage.SucceededResumeSession({ me }),
          onFailure: () => AppMessage.FailedResumeSession()
        }))
      )
      : first
  },
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    SucceededResumeSession: ($, { me }) => $.evolve({ me, checking: false, sessions: (n) => n + 1 }),
    FailedResumeSession: ($) => $.evolve({ checking: false }),
    SignedIn: ($, { me }) => $.evolve({ me, error: null, sessions: (n) => n + 1 }),
    SignedOut: ($) => $.evolve({ me: null }).run(SignOut.make())
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  head: () => [HtmlHead.lang("en"), Head.title("Agent platform")],
  view: (h, model) =>
    model.checking
      ? h.div.class("pad").children(
        h.p.class("muted").attr("role", "status").children("Loading…"),
        Away(h, { key: "away" })
      )
      : model.me === null
      ? Login(h, {
        key: "login",
        props: { error: model.error, returnTo: AppRoute.print(model.route) },
        onEmit: { SignedIn: ({ me }) => AppMessage.SignedIn({ me }) }
      })
      : Shell(h, {
        key: `${model.me.user.id}:${model.sessions}`,
        props: { me: model.me, route: model.route },
        onEmit: { SignedOut: () => AppMessage.SignedOut() }
      })
}).pipe(Component.provide([Now]))
