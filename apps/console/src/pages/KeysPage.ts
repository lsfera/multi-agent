import type { ScopeView } from "@agent-platform/contracts"
import { ScopeViewSchema, SlotViewSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bind, Unbind } from "../api/commands"
import { GetConfig } from "../api/queries"
import { failureText, Loading, PageHeader, Problem } from "../ui"

const title = (s: ScopeView) => s.level === "tenant" ? "Tenant" : `${s.level === "team" ? "Team" : "Job"} ${s.scopeId}`

const SlotRowMessage = UiSchema.TaggedEnum({
  ChoseSecret: { secret: Schema.String },
  ToggledOverride: { on: Schema.Boolean },
  ClickedRemove: {},
  Failed: { reason: Schema.String }
})
const slotFailed = (e: { readonly message: string }) => SlotRowMessage.Failed({ reason: e.message })

/** One setting at one scope: what is in force there, and the secret bound here, when the reader may set it. */
const SlotRow = Html.component({
  name: "SlotRow",
  props: Schema.Struct({ scope: ScopeViewSchema, slot: SlotViewSchema, secrets: Schema.Array(Schema.String) }),
  model: Schema.Struct({ override: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: SlotRowMessage
}).make({
  init: ($) => ({ override: $.props.slot.own?.allowOverride ?? true, error: null }),
  update: {
    ChoseSecret: ($, { secret }) => {
      const { scope, slot } = $.props
      return $.evolve({ error: null }).run(
        Bind.make({
          level: scope.level,
          scopeId: scope.scopeId,
          slot: slot.slot,
          secret,
          allowOverride: $.model.override
        })
          .pipe(Command.match({ onSuccess: () => Component.noop, onFailure: slotFailed }))
      )
    },
    ToggledOverride: ($, { on }) => {
      const { scope, slot } = $.props
      const next = $.evolve({ override: on, error: null })
      return slot.own === undefined ? next : next.run(
        Bind.make({
          level: scope.level,
          scopeId: scope.scopeId,
          slot: slot.slot,
          secret: slot.own.secret,
          allowOverride: on
        })
          .pipe(Command.match({ onSuccess: () => Component.noop, onFailure: slotFailed }))
      )
    },
    ClickedRemove: ($) => {
      const { scope, slot } = $.props
      return $.evolve({ error: null }).run(
        Unbind.make({ level: scope.level, scopeId: scope.scopeId, slot: slot.slot })
          .pipe(Command.match({ onSuccess: () => Component.noop, onFailure: slotFailed }))
      )
    },
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { secrets, slot } = h.props
    const busy = h.isRunning(Bind) || h.isRunning(Unbind)
    return h.tr.attr("aria-label", slot.slot).children(
      h.td(slot.slot),
      h.td(
        slot.effective
          ? h.span(`${slot.effective.secret} `, h.span.class("muted").children(`from ${slot.effective.level}`))
          : h.span.class("muted").children("nothing")
      ),
      h.td(
        slot.canSet
          ? h.span.class("row").children(
            h.select.attr("aria-label", `secret for ${slot.slot}`).value(slot.own?.secret ?? "").disabled(busy)
              .on("change", ({ value }) => SlotRowMessage.ChoseSecret({ secret: value }))
              .children(
                h.option.key("").attr("value", "").disabled(true).children("inherit"),
                ...secrets.map((n) => h.option.key(n).attr("value", n).children(n))
              ),
            h.label.class("muted").children(
              h.input.attr("type", "checkbox").checked(m.override).disabled(busy)
                .on("change", ({ checked }) => SlotRowMessage.ToggledOverride({ on: checked })),
              " narrower levels may override"
            ),
            slot.own && h.button.attr("type", "button").disabled(busy).on("click", SlotRowMessage.ClickedRemove())
              .children("Remove")
          )
          : h.span.class("muted").children(slot.own?.secret ?? "not yours to set"),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
      )
    )
  }
})

/** Which secret pays for and unlocks what, at each scope the reader may see. */
export const KeysPage = Html.component({
  name: "KeysPage",
  model: Schema.Null,
  message: Schema.Never,
  queries: { config: { query: GetConfig, args: () => ({}) } }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.section(
      PageHeader(h, "Keys"),
      h.p.class("muted").children(
        "Which secret pays for and unlocks what. The most specific setting wins, unless a wider one forbids override. "
          + "Only names are shown; a job whose key changes has to be admitted again."
      ),
      AsyncResult.match(h.queries.config, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: config }) =>
          h.div(
            ...config.scopes.map((scope) =>
              h.div.key(`${scope.level}/${scope.scopeId}`).class("card").attr("aria-label", title(scope)).children(
                h.strong(title(scope)),
                h.table(
                  h.thead(h.tr(["Setting", "In force", "Set here"].map((c) => h.th.key(c).children(c)))),
                  h.tbody(
                    scope.slots.map((slot) =>
                      SlotRow(h, {
                        key: `${scope.level}/${scope.scopeId}/${slot.slot}`,
                        props: { scope, slot, secrets: config.secrets }
                      })
                    )
                  )
                )
              )
            )
          )
      })
    )
})
