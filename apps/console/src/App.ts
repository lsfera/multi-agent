import type { User } from "@agent-platform/contracts"
import { MeSchema } from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html"
import { GetApprovals, GetAuthConfig, GetAway, GetDevUsers, GetMe } from "./api/queries"
import { ResumeSession, SignInAsDevUser, SignOut, StartOidcSignIn } from "./api/session"
import { Divider } from "./divider"
import {
  ACCOUNT,
  DEFAULT_MENU,
  foldedOrNot,
  isDefaultMenu,
  KeepMenu,
  keptMenu,
  MENU,
  MenuLayout,
  Section,
  withAccount,
  withWidth
} from "./layout"
import { chapterOf, manualHref, SIGNING_IN } from "./manual"
import { groupTitle, NavGroup, pageFor, pageHref, pageOf, titleOf, visiblePages } from "./nav"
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
import { RemoteAgentsPage } from "./pages/RemoteAgentsPage"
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

/** The user manual, in a tab of its own: what one is doing here stays as it is. */
const ManualLink = <Msg>(h: Html.H<Msg>, href: string) =>
  h.a.attrs({ href, target: "_blank", rel: "noopener" }).children("User manual")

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
            ThemePicker(h, { key: "theme" }),
            ManualLink(h, manualHref(SIGNING_IN))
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
            ThemePicker(h, { key: "theme" }),
            ManualLink(h, manualHref(SIGNING_IN))
          )
    })
})

// ---- Signed in ----

const ShellMessage = UiSchema.TaggedEnum({
  ClickedSignOut: {},
  ClickedMenu: {},
  WentToPage: {},
  ClickedSkip: {},
  FocusedMain: {},
  TookEdge: { x: Schema.Number },
  MovedEdge: { x: Schema.Number },
  TookAccount: { y: Schema.Number },
  MovedAccount: { y: Schema.Number },
  MeasuredPanel: { from: Schema.Number },
  DroppedPanel: {},
  ChoseWidth: { width: Schema.NullOr(Schema.Number) },
  ChoseHeight: { height: Schema.NullOr(Schema.Number) },
  ClickedSection: { section: Section },
  RestoredMenu: {}
})
const Main = Html.ref("Main", "main")
const Sidebar = Html.ref("Sidebar", "aside")
const Account = Html.ref("Account", "div")
const ShellEvents = UiSchema.TaggedEnum({ SignedOut: {} })

const canApprove = (user: User) => visiblePages(user).some((p) => p.id === "Approvals")

/** The menu and the page. Each signed-in session has its own query cache, so nothing read for one is shown to another. */
const Shell = Html.component({
  name: "Shell",
  props: Schema.Struct({ me: MeSchema, route: AppRoute }),
  model: Schema.Struct({
    /** Whether the menu is open on a narrow screen; a wide one always shows it. */
    menu: Schema.Boolean,
    /** How wide it is on a wide one, how high the account in it, and which of its sections are folded. */
    layout: MenuLayout,
    /** A line is held: from where on the page the panel's size counts. */
    from: Schema.NullOr(Schema.Number)
  }),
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
  init: () => ({ menu: false, layout: keptMenu(), from: null }),
  update: {
    ClickedSignOut: ($) => $.emit(ShellEvents.SignedOut()),
    ClickedMenu: ($) => $.evolve({ menu: (open) => !open }),
    WentToPage: ($) => $.evolve({ menu: false }),
    ClickedSkip: ($) => $.run(HtmlCommand.focus(Main, () => ShellMessage.FocusedMain())),
    FocusedMain: ($) => $.model,
    TookEdge: ($, { x }) =>
      $.evolve({ from: null }).run(
        HtmlCommand.measure(
          Sidebar,
          (rect) =>
            ShellMessage.MeasuredPanel({
              from: x - Option.match(rect, { onNone: () => MENU.first, onSome: (r) => r.width })
            })
        )
      ),
    // The account's lower end stays where it is, so it grows as the line goes up.
    TookAccount: ($, { y }) =>
      $.evolve({ from: null }).run(
        HtmlCommand.measure(
          Account,
          (rect) =>
            ShellMessage.MeasuredPanel({
              from: y + Option.match(rect, { onNone: () => ACCOUNT.first, onSome: (r) => r.height })
            })
        )
      ),
    MovedAccount: ($, { y }) =>
      $.model.from === null ? $.model : $.evolve({ layout: withAccount($.model.layout, $.model.from - y) }),
    MeasuredPanel: ($, { from }) => $.evolve({ from }),
    MovedEdge: ($, { x }) =>
      $.model.from === null ? $.model : $.evolve({ layout: withWidth($.model.layout, x - $.model.from) }),
    DroppedPanel: ($) => $.evolve({ from: null }).run(KeepMenu.make({ layout: $.model.layout })),
    ChoseWidth: ($, { width }) => {
      const layout = withWidth($.model.layout, width)
      return $.evolve({ layout }).run(KeepMenu.make({ layout }))
    },
    ChoseHeight: ($, { height }) => {
      const layout = withAccount($.model.layout, height)
      return $.evolve({ layout }).run(KeepMenu.make({ layout }))
    },
    ClickedSection: ($, { section }) => {
      const layout = foldedOrNot($.model.layout, section)
      return $.evolve({ layout }).run(KeepMenu.make({ layout }))
    },
    RestoredMenu: ($) => $.evolve({ layout: DEFAULT_MENU }).run(KeepMenu.make({ layout: DEFAULT_MENU }))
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
    const { account, folded, width } = model.layout
    const groups = NavGroup.literals
      .map((g) => ({ group: g, items: tabs.filter((t) => t.group === g), open: !folded.includes(g) }))
      .filter((g) => g.items.length > 0)
    /** A section's title, which folds what is under it and opens it again. */
    const title = (section: Section) =>
      h.button.class("nav-title").attrs({
        type: "button",
        "aria-expanded": aria(!folded.includes(section)),
        title: folded.includes(section) ? "Open this section" : "Fold this section"
      }).on("click", ShellMessage.ClickedSection({ section }))
    const count = (what: string) =>
      h.span.class("count").children(String(waiting), h.span.class("sr-only").children(` ${what}`))
    return h.div.class("shell").style(width === null ? {} : { "--menu": `${width}px` }).children(
      // For a keyboard: past the menu, straight to the page. A button, since a link to an anchor would be a route here.
      h.button.class("skip").attr("type", "button").on("click", ShellMessage.ClickedSkip()).children("Skip the menu"),
      h.aside.ref(Sidebar).class("sidebar", model.menu && "open").children(
        h.div.class("brand-row").children(
          h.strong.class("brand").children("Agent platform"),
          h.button.class("menu-button").attrs({
            type: "button",
            "aria-expanded": aria(model.menu),
            "aria-controls": "menu"
          }).on("click", ShellMessage.ClickedMenu()).children(
            "Menu",
            waiting > 0 && count(waiting === 1 ? "approval waiting" : "approvals waiting")
          )
        ),
        h.nav.attrs({ id: "menu", "aria-label": "Pages" }).children(
          groups.map((g) =>
            h.div.key(g.group).class("nav-group").children(
              title(g.group).children(
                groupTitle[g.group],
                // What waits is still told when its page is folded away.
                !g.open && waiting > 0 && current !== "Approvals" && g.items.some((t) => t.id === "Approvals") &&
                  count("waiting")
              ),
              // Folded, it still shows the page one is on.
              g.items.filter((t) => g.open || t.id === current).map((t) =>
                h.a.key(t.id)
                  .attr("href", pageHref(t.id))
                  .class("tab", t.id === current && "active")
                  .attr("aria-current", t.id === current ? "page" : undefined)
                  .on("click", ShellMessage.WentToPage())
                  .children(
                    t.label,
                    t.id === "Approvals" && waiting > 0 && count("waiting")
                  )
              )
            )
          )
        ),
        ManualLink(h, chapterOf(user, route)).class("tab", "to-manual"),
        !folded.includes("account") && Divider(h, {
          key: "account",
          props: {
            label: "Height of the account",
            stacked: true,
            value: account ?? ACCOUNT.first,
            ...ACCOUNT,
            step: 16
          },
          onEmit: {
            Taken: ({ at }) => ShellMessage.TookAccount({ y: at }),
            Moved: ({ at }) => ShellMessage.MovedAccount({ y: at }),
            Dropped: () => ShellMessage.DroppedPanel(),
            Chosen: ({ value }) => ShellMessage.ChoseHeight({ height: value }),
            Restored: () => ShellMessage.ChoseHeight({ height: null })
          }
        }),
        h.div.ref(Account).class("account").style(
          account === null || folded.includes("account") ? {} : { "--account": `${account}px` }
        ).children(
          // Folded, it still says who is signed in.
          title("account").children(`${user.displayName} · ${user.tenant}`),
          !folded.includes("account") && h.div.class("row").children(
            ThemePicker(h, { key: "theme" }),
            h.button.on("click", ShellMessage.ClickedSignOut()).children("Sign out")
          )
        )
      ),
      Divider(h, {
        key: "edge",
        props: { label: "Width of the menu", value: width ?? MENU.first, ...MENU, step: 16 },
        onEmit: {
          Taken: ({ at }) => ShellMessage.TookEdge({ x: at }),
          Moved: ({ at }) => ShellMessage.MovedEdge({ x: at }),
          Dropped: () => ShellMessage.DroppedPanel(),
          Chosen: ({ value }) => ShellMessage.ChoseWidth({ width: value }),
          Restored: () => ShellMessage.ChoseWidth({ width: null })
        }
      }),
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
            ChatPage(h, {
              key: `chat?${r.search.job ?? ""}`,
              props: { user, job: r.search.job ?? null, run: null, menuChanged: false }
            }),
          ChatRun: (r) =>
            ChatPage(h, {
              key: `chat:${r.params.id}`,
              props: { user, job: null, run: r.params.id, menuChanged: !isDefaultMenu(model.layout) },
              onEmit: { RestoredLayout: () => ShellMessage.RestoredMenu() }
            }),
          Apis: (r) =>
            IntegrationsPage(h, { key: `apis?${r.search.find ?? ""}`, props: { user, find: r.search.find ?? "" } }),
          Packs: () => PacksPage(h, { key: "packs", props: { user } }),
          Catalog: () => CatalogPage(h, { key: "catalog" }),
          Peers: () => RemoteAgentsPage(h, { key: "remote-agents" }),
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
