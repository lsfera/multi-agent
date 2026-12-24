import type { ScopeView } from "@agent-platform/contracts"
import { ScopeViewSchema, SlotViewSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bind, Unbind } from "../api/commands"
import { GetConfig } from "../api/queries"
import { matches, paginate } from "../list"
import { Accordion, Cell, failureText, Loading, PageHeader, Pager, Problem, SearchBox } from "../ui"
import { slotText } from "../words"

const title = (s: ScopeView) => s.level === "tenant" ? "Tenant" : `${s.level === "team" ? "Team" : "Job"} ${s.scopeId}`

/** What a job has of its own, for the closed part: most have nothing and use what is set above them. */
export const ownKeys = (s: ScopeView): string => {
  const own = s.slots.flatMap((slot) => slot.own === undefined ? [] : [`${slotText(slot.slot)} is ${slot.own.secret}`])
  return own.length === 0 ? "nothing of its own: it uses what is set above" : own.join(", ")
}

const SlotRowMessage = UiSchema.TaggedEnum({
  /** An empty name: nothing of its own here, so what a wider level says applies. */
  ChoseSecret: { secret: Schema.String },
  ToggledOverride: { on: Schema.Boolean },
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
      const at = { level: scope.level, scopeId: scope.scopeId, slot: slot.slot }
      if (secret === "") {
        return slot.own === undefined ? $.model : $.evolve({ error: null }).run(
          Unbind.make(at).pipe(Command.match({ onSuccess: () => Component.noop, onFailure: slotFailed }))
        )
      }
      return $.evolve({ error: null }).run(
        Bind.make({ ...at, secret, allowOverride: $.model.override })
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
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { scope, secrets, slot } = h.props
    const busy = h.isRunning(Bind) || h.isRunning(Unbind)
    return h.tr(
      Cell(h, "For").children(h.div(slotText(slot.slot)), h.code.class("muted").children(slot.slot)),
      Cell(h, "In force").children(
        slot.effective
          ? h.span(`${slot.effective.secret} `, h.span.class("muted").children(`from ${slot.effective.level}`))
          : h.span.class("muted").children("not set")
      ),
      Cell(h, "Set here").children(
        slot.canSet
          ? h.span.class("row", "wrapping").children(
            h.select.attr("aria-label", `secret for ${slot.slot}`).value(slot.own?.secret ?? "").disabled(busy)
              .on("change", ({ value }) => SlotRowMessage.ChoseSecret({ secret: value }))
              .children(
                h.option.key("").attr("value", "").children(scope.level === "tenant" ? "nothing here" : "as set above"),
                ...secrets.map((n) => h.option.key(n).attr("value", n).children(n))
              ),
            // Nothing is narrower than a job.
            scope.level !== "job" && h.label.class("muted").children(
              h.input.attr("type", "checkbox").checked(m.override).disabled(busy)
                .on("change", ({ checked }) => SlotRowMessage.ToggledOverride({ on: checked })),
              scope.level === "tenant" ? " a team or a job may use another" : " a job may use another"
            )
          )
          : h.span.class("muted").children(slot.own?.secret ?? "not yours to set"),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
      )
    )
  }
})

const KeysPageMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number }
})

/** Which secret pays for and unlocks what, at each scope the reader may see. */
export const KeysPage = Html.component({
  name: "KeysPage",
  model: Schema.Struct({ search: Schema.String, page: Schema.Number }),
  message: KeysPageMessage,
  queries: { config: { query: GetConfig, args: () => ({}) } }
}).make({
  init: () => ({ search: "", page: 0 }),
  update: {
    // A new search starts from its first page.
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "Keys",
        "Which secret each model, database and server is reached with. A job uses its own if it has one, then its "
          + "team's, then the tenant's. Only names are shown here, never the secrets. A job whose key changes has to "
          + "be admitted again."
      ),
      AsyncResult.match(h.queries.config, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: config }) => {
          const slots = (scope: ScopeView) =>
            h.table.class("stack").children(
              h.thead(h.tr(["For", "In force", "Set here"].map((c) => h.th.key(c).attr("scope", "col").children(c)))),
              h.tbody(
                scope.slots.map((slot) =>
                  SlotRow(h, {
                    key: `${scope.level}/${scope.scopeId}/${slot.slot}`,
                    props: { scope, slot, secrets: config.secrets }
                  })
                )
              )
            )
          const jobs = config.scopes.filter((s) => s.level === "job")
          const found = jobs.filter((s) => matches(m.search, [s.scopeId, ownKeys(s)]))
          const paged = paginate(found, m.page)
          return h.div(
            ...config.scopes.filter((s) => s.level !== "job").map((scope) =>
              h.div.key(`${scope.level}/${scope.scopeId}`).class("card").attr("aria-label", title(scope)).children(
                h.h2(title(scope)),
                slots(scope)
              )
            ),
            jobs.length > 0 && h.h2.key("jobs").children("Jobs"),
            jobs.length > 0 && h.div.key("find").class("row", "wrapping", "filters").children(
              SearchBox(h, {
                label: "Find a job",
                placeholder: "Find by job or key",
                value: m.search,
                onInput: (search) => KeysPageMessage.UpdatedSearch({ search })
              }),
              Pager(h, {
                noun: "jobs",
                one: "job",
                paged,
                previous: KeysPageMessage.WentToPage({ page: paged.page - 1 }),
                next: KeysPageMessage.WentToPage({ page: paged.page + 1 })
              })
            ),
            jobs.length > 0 && found.length === 0 &&
              h.p.key("none").class("muted").children("No job matches. Clear the search."),
            found.length > 0 && h.div.key("list").class("card", "folded").children(
              paged.items.map((scope) =>
                h.div.key(scope.scopeId).attr("aria-label", title(scope)).children(
                  Accordion(h, { title: scope.scopeId, hint: ownKeys(scope) }, slots(scope))
                )
              )
            )
          )
        }
      })
    )
})
