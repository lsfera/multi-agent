import type { ConfigView, PluginView } from "@agent-platform/contracts"
import { PluginToolInfoSchema, PluginViewSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bind, GrantPlugin, RemovePlugin, TryPluginTool } from "../api/commands"
import { GetConfig, GetPlugins } from "../api/queries"
import { ConfirmButton, EmptyState, failureText, Loading, PageHeader, Problem } from "../ui"
import { installText, machineText, partlyInstalled, reachText, shareText } from "../words"

const statusOf = (p: PluginView): { text: string; badge: string } => {
  const g = p.grant
  if (!g) return { text: "not installed", badge: "" }
  if (g.desired === "removed") return { text: g.phase === "failed" ? "removal failed" : "removing", badge: "pending" }
  if (g.phase === "failed") return { text: installText(g), badge: "failed" }
  if (p.stale) return { text: "changed since granted", badge: "pending" }
  if (g.phase !== "ready") return { text: installText(g), badge: "installing" }
  if (g.healthy === false) return { text: installText(g), badge: "failed" }
  const partly = partlyInstalled(g.hosts ?? [])
  return partly ? { text: partly, badge: "pending" } : { text: installText(g), badge: "ready" }
}

/** The server's secret slots as the tenant sees them. */
const tenantSlots = (config: ConfigView | undefined, plugin: PluginView) => {
  const tenant = config?.scopes.find((s) => s.level === "tenant")
  return plugin.secrets.map((x) =>
    tenant?.slots.find((s) => s.slot === x.slot) ?? { slot: x.slot, canSet: false, effective: undefined }
  )
}

// ---- Reviewing and granting ----

const STEPS = ["Review", "Connect", "Tools", "Grant"] as const

const InstallStepsMessage = UiSchema.TaggedEnum({
  ClickedBack: {},
  ClickedNext: {},
  ChoseSecret: { slot: Schema.String, secret: Schema.String },
  ToggledTool: { tool: Schema.String, on: Schema.Boolean },
  UpdatedReason: { reason: Schema.String },
  ClickedGrant: {},
  SucceededGrantPlugin: {},
  Failed: { reason: Schema.String }
})
const InstallStepsEvents = UiSchema.TaggedEnum({ Closed: {} })
const installFailed = (e: { readonly message: string }) => InstallStepsMessage.Failed({ reason: e.message })

/** Review an entry, pick its secrets, choose its tools and grant it, with a reason that is recorded. */
const InstallSteps = Html.component({
  name: "InstallSteps",
  props: Schema.Struct({ plugin: PluginViewSchema }),
  model: Schema.Struct({
    step: Schema.Number,
    tools: Schema.Array(Schema.String),
    reason: Schema.String,
    error: Schema.NullOr(Schema.String)
  }),
  message: InstallStepsMessage,
  events: InstallStepsEvents,
  queries: { config: { query: GetConfig, args: () => ({}) } }
}).make({
  init: ($) => ({ step: 0, tools: $.props.plugin.tools.map((t) => t.name), reason: "", error: null }),
  update: {
    ClickedBack: ($) => $.model.step === 0 ? $.emit(InstallStepsEvents.Closed()) : $.evolve({ step: (s) => s - 1 }),
    ClickedNext: ($) => $.evolve({ step: (s) => Math.min(s + 1, STEPS.length - 1) }),
    ChoseSecret: ($, { secret, slot }) =>
      $.evolve({ error: null }).run(
        Bind.make({ level: "tenant", scopeId: "", slot, secret, allowOverride: false }).pipe(
          Command.match({ onSuccess: () => Component.noop, onFailure: installFailed })
        )
      ),
    ToggledTool: ($, { on, tool }) =>
      $.evolve({ tools: (l) => on ? [...l.filter((x) => x !== tool), tool] : l.filter((x) => x !== tool) }),
    UpdatedReason: ($, { reason }) => $.evolve({ reason }),
    ClickedGrant: ($) =>
      $.model.reason.trim() === "" ? $.model : $.evolve({ error: null }).run(
        GrantPlugin.make({
          pluginId: $.props.plugin.id,
          entryHash: $.props.plugin.hash,
          tools: $.model.tools,
          reason: $.model.reason
        }).pipe(
          Command.match({ onSuccess: () => InstallStepsMessage.SucceededGrantPlugin(), onFailure: installFailed })
        )
      ),
    SucceededGrantPlugin: ($) => $.emit(InstallStepsEvents.Closed()),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { plugin } = h.props
    const config = AsyncResult.isSuccess(h.queries.config) ? h.queries.config.value : undefined
    const slots = tenantSlots(config, plugin)
    const connected = slots.every((s) => s.effective !== undefined)
    const entry = (term: string, detail: string) => h.div.key(term).children(h.dt(term), h.dd(detail))
    return h.div.class("card").attr("aria-label", "install").children(
      h.ol.class("steps").children(
        STEPS.map((name, i) => h.li.key(name).attr("aria-current", i === m.step ? "step" : "false").children(name))
      ),
      m.step === 0 && h.dl(
        plugin.hosted
          ? entry("Address", `${plugin.hosted.url} (run by its publisher: nothing is installed)`)
          : entry("Image", plugin.image ?? ""),
        plugin.confinement && entry("It can reach", reachText(plugin.confinement)),
        plugin.confinement && entry("It may use", shareText(plugin.confinement)),
        entry("Source", `${plugin.source} · ${plugin.license}`),
        entry("Secrets it needs", plugin.secrets.map((s) => s.description).join(" ") || "none"),
        h.div.key("Assessment").children(
          h.dt("Assessment"),
          h.dd(plugin.assessment.map((a) => h.div.key(a).children(a)))
        )
      ),
      m.step === 1 && h.div(
        h.p.class("muted").children(
          "Pick each secret by name. Values are never shown; ",
          plugin.hosted ? "the worker sends the key when it connects." : "the installer reads them."
        ),
        ...slots.map((s) =>
          h.label.key(s.slot).children(
            `${s.slot} `,
            h.select.attr("aria-label", s.slot).value(s.effective?.secret ?? "").disabled(!s.canSet)
              .on("change", ({ value }) => InstallStepsMessage.ChoseSecret({ slot: s.slot, secret: value }))
              .children(
                h.option.key("").attr("value", "").disabled(true).children("choose a secret"),
                ...[...new Set([...(config?.secrets ?? []), ...(s.effective ? [s.effective.secret] : [])])]
                  .map((n) => h.option.key(n).attr("value", n).children(n))
              ),
            " ",
            s.effective && h.span.class("muted").children(`set at ${s.effective.level} level`)
          )
        ),
        slots.length === 0 && h.p.class("muted").children("This server needs no secret.")
      ),
      m.step === 2 && h.div(
        h.p.class("muted").children(
          "Agents can only use the tools ticked here. A tool that changes something waits for a person's approval."
        ),
        ...plugin.tools.map((t) =>
          h.label.key(t.name).children(
            h.input.attr("type", "checkbox").checked(m.tools.includes(t.name))
              .on("change", ({ checked }) => InstallStepsMessage.ToggledTool({ tool: t.name, on: checked })),
            " ",
            h.strong(t.name),
            `: ${t.description} `,
            h.span.class("muted").children(
              `(${t.classification}, needs ${t.capability}${
                t.sideEffect !== "write"
                  ? ""
                  : t.atMostOnce
                  ? ", changes something and cannot be repeated safely"
                  : ", changes something"
              }${
                t.fixed
                  ? `; always sends ${Object.entries(t.fixed).map(([k, v]) => `${k}=${String(v)}`).join(", ")}`
                  : ""
              })`
            )
          )
        )
      ),
      m.step === 3 && h.div(
        h.p.class("muted").children(
          "Granting runs this third-party server for your tenant. It is recorded with your name and reason."
        ),
        h.input.attr("placeholder", "Why this server, and what you checked").value(m.reason)
          .on("input", ({ value }) => InstallStepsMessage.UpdatedReason({ reason: value }))
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      h.div.class("row").children(
        h.button.attr("type", "button").on("click", InstallStepsMessage.ClickedBack())
          .children(m.step === 0 ? "Cancel" : "Back"),
        m.step < 3 && h.button.class("primary").attr("type", "button")
          .disabled((m.step === 1 && !connected) || (m.step === 2 && m.tools.length === 0))
          .on("click", InstallStepsMessage.ClickedNext()).children("Next"),
        m.step === 3 && h.button.class("primary").attr("type", "button")
          .disabled(m.reason.trim() === "" || h.isRunning(GrantPlugin))
          .on("click", InstallStepsMessage.ClickedGrant()).children("Grant and install")
      )
    )
  }
})

// ---- Trying a granted tool ----

const TryToolMessage = UiSchema.TaggedEnum({
  UpdatedArgument: { name: Schema.String, value: Schema.String },
  SubmittedTry: {},
  Answered: { text: Schema.String }
})

/** One granted tool, called by hand with what is typed. */
const TryTool = Html.component({
  name: "TryTool",
  props: Schema.Struct({ pluginId: Schema.String, tool: PluginToolInfoSchema }),
  model: Schema.Struct({ args: Schema.Record(Schema.String, Schema.String), out: Schema.NullOr(Schema.String) }),
  message: TryToolMessage
}).make({
  init: () => ({ args: {}, out: null }),
  update: {
    UpdatedArgument: ($, { name, value }) => $.evolve({ args: (a) => ({ ...a, [name]: value }) }),
    SubmittedTry: ($) => {
      const { pluginId, tool } = $.props
      const typed = Object.fromEntries(
        Object.entries(tool.parameters).flatMap(([name, p]) => {
          const v = $.model.args[name]
          if (v === undefined || v === "") return []
          return [[name, p.type === "number" ? Number(v) : p.type === "boolean" ? v === "true" : v] as const]
        })
      )
      return $.run(
        TryPluginTool.make({ pluginId, tool: tool.name, args: typed }).pipe(Command.match({
          onSuccess: ({ result }) => TryToolMessage.Answered({ text: JSON.stringify(result, null, 2) ?? "undefined" }),
          onFailure: (e) => TryToolMessage.Answered({ text: e.message })
        }))
      )
    },
    Answered: ($, { text }) => $.evolve({ out: text })
  },
  view: (h, m) => {
    const { tool } = h.props
    return h.form.attr("aria-label", `try ${tool.name}`).on("submit", TryToolMessage.SubmittedTry()).children(
      h.div.class("row").children(
        h.strong(tool.name),
        ...Object.entries(tool.parameters).map(([name, p]) =>
          h.input.key(name).attrs({ "aria-label": name, placeholder: p.description ?? name })
            .value(m.args[name] ?? "")
            .on("input", ({ value }) => TryToolMessage.UpdatedArgument({ name, value }))
        ),
        h.button.attr("type", "submit").disabled(h.isRunning(TryPluginTool)).children("Try it")
      ),
      m.out !== null && h.pre(m.out)
    )
  }
})

// ---- One server ----

const PluginCardMessage = UiSchema.TaggedEnum({
  ClickedInstall: {},
  ClosedInstall: {},
  ConfirmedRemove: {},
  Failed: { reason: Schema.String }
})

/** A catalog entry, whether and how it is granted, and what the reader may do about it. */
const PluginCard = Html.component({
  name: "PluginCard",
  props: Schema.Struct({ plugin: PluginViewSchema }),
  model: Schema.Struct({ installing: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: PluginCardMessage
}).make({
  init: () => ({ installing: false, error: null }),
  update: {
    ClickedInstall: ($) => $.evolve({ installing: true }),
    ClosedInstall: ($) => $.evolve({ installing: false }),
    ConfirmedRemove: ($) =>
      $.evolve({ error: null }).run(
        RemovePlugin.make({ pluginId: $.props.plugin.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: (e) => PluginCardMessage.Failed({ reason: e.message })
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { plugin } = h.props
    const { grant } = plugin
    const status = statusOf(plugin)
    const installed = grant?.desired === "installed"
    const machines = grant?.hosts ?? []
    const offerInstall = plugin.canGrant && (!installed || plugin.stale || grant.phase === "failed")
    return h.div.class("card").attr("aria-label", `server ${plugin.id}`).children(
      h.div(
        h.strong(plugin.title),
        " ",
        h.span.class("muted").children(`${plugin.publisher} · ${plugin.version}`),
        " ",
        h.span.class("badge", `badge-${status.badge}`).children(status.text)
      ),
      h.div.class("muted").children(plugin.description),
      h.div.class("muted").children(
        `Used by: ${plugin.usedBy.join(", ") || "no agent yet"}`,
        grant ? ` · granted by ${grant.grantedBy}: ${grant.reason}` : ""
      ),
      grant && grant.steps.length > 0 && grant.phase !== "pending" &&
        h.ul.class("checks").attr("aria-label", "install steps").children(
          grant.steps.map((s) => h.li.key(s).children(s))
        ),
      grant?.detail !== undefined && h.p.class("error").children(grant.detail),
      // With one machine, what is said above is said of it.
      installed && machines.length > 1 && h.ul.attr("aria-label", "machines").children(
        machines.map((x) => h.li.key(x.host).children(machineText(x)))
      ),
      installed && grant.phase === "pending" && plugin.hosted === undefined && h.p.class("muted").children(
        "Waiting for an installer to take it up. In development you start it: pnpm --filter @agent-platform/installer serve."
      ),
      h.div.class("row").children(
        offerInstall && !m.installing && h.button.class("primary").attr("type", "button")
          .on("click", PluginCardMessage.ClickedInstall()).children("Review and install"),
        plugin.canGrant && grant && (installed || grant.phase === "failed") && ConfirmButton(h, {
          key: "remove",
          props: { label: "Remove", confirm: "Click again to remove this server", busy: h.isRunning(RemovePlugin) },
          onEmit: { Confirmed: () => PluginCardMessage.ConfirmedRemove() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      m.installing && offerInstall && InstallSteps(h, {
        key: "install",
        props: { plugin },
        onEmit: { Closed: () => PluginCardMessage.ClosedInstall() }
      }),
      ...(plugin.canGrant && installed && grant.phase === "ready" && !plugin.stale
        ? plugin.tools
          // By hand there is no approval, so only reads are tried.
          .filter((t) => grant.tools.includes(t.name) && t.sideEffect !== "write")
          .map((tool) => TryTool(h, { key: `try:${tool.name}`, props: { pluginId: plugin.id, tool } }))
        : [])
    )
  }
})

// ---- The page ----

/** MCP servers this platform can run or reach, each granted by a tenant administrator before anything runs. */
export const CatalogPage = Html.component({
  name: "CatalogPage",
  model: Schema.Null,
  message: Schema.Never,
  queries: { plugins: { query: GetPlugins, args: () => ({}) } }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.section(
      PageHeader(
        h,
        "Catalog",
        "Servers of ready-made tools (MCP) this platform can run or reach. Nothing is installed or called until a "
          + "tenant administrator has reviewed an entry and granted it."
      ),
      AsyncResult.match(h.queries.plugins, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: plugins }) =>
          plugins.length === 0
            ? EmptyState(h, "The catalog is empty.", "Its entries are reviewed in git, in the folder mcp-catalog.")
            : h.div(...plugins.map((plugin) => PluginCard(h, { key: plugin.id, props: { plugin } })))
      })
    )
})
