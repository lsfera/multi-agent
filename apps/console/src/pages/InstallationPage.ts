import { DashboardPeriodSchema, type InstallationNow } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { GetInstallation, GetInstallationNow } from "../api/queries"
import { AppRoute } from "../routes"
import { aria, Cell, EmptyState, failureText, Loading, PageHeader, Problem, when } from "../ui"
import { count, moveStateText } from "../words"
import { outcomesText, runsOf } from "./dashboard"
import { charts, counting, now, tallies, Tile, times, totals } from "./dashboardParts"

const InstallationMessage = UiSchema.TaggedEnum({ ShowedAll: {} })
type H = Html.H<typeof InstallationMessage.Type>

const AskedSchema = Schema.Struct({
  period: Schema.optional(DashboardPeriodSchema),
  trials: Schema.optional(Schema.Literal("yes"))
})

const head = (h: H, columns: ReadonlyArray<string>) =>
  h.thead(h.tr(columns.map((c) => h.th.key(c).attr("scope", "col").children(c))))

/** What each tenant has going, those with nothing left to a line below. */
const tenants = (h: H, { tenants: all }: InstallationNow) => {
  const going = all.filter((t) => t.atWork + t.queued + t.waitingApproval + t.waitingInput > 0)
  const idle = all.length - going.length
  return h.section.key("tenants").children(
    going.length > 0 && h.table.key("going").class("stack", "numbers").children(
      head(h, ["Tenant", "At work", "Waiting for their turn", "Waiting for approval", "Waiting for an answer", "Pool"]),
      h.tbody(going.map((t) =>
        h.tr.key(t.id).children(
          Cell(h, "Tenant").children(t.id),
          Cell(h, "At work").children(
            t.atWork.toLocaleString(),
            t.limit !== undefined && h.span.class("muted").children(` of ${t.limit.toLocaleString()}`)
          ),
          Cell(h, "Waiting for their turn").children(
            t.queued.toLocaleString(),
            t.queuedSince !== undefined &&
              h.span.class("muted").children(", first asked ", when(h, t.queuedSince, `turn ${t.id} `))
          ),
          Cell(h, "Waiting for approval").children(t.waitingApproval.toLocaleString()),
          Cell(h, "Waiting for an answer").children(t.waitingInput.toLocaleString()),
          Cell(h, "Pool").children(t.pool ?? "none")
        )
      ))
    ),
    h.p.key("idle").class("muted").children(
      going.length === 0
        ? `None of ${count(all.length, "tenant")} has anything going.`
        : idle > 0 && `${count(idle, "other tenant")} with nothing going.`
    )
  )
}

const pools = (h: H, { pools: all }: InstallationNow) =>
  h.section.key("pools").children(
    h.h2("Pools of worker machines"),
    h.p.class("muted").children(
      "Each machine works for every tenant of its pool, so how many a pool needs follows from its busiest tenant. Here each member of a team counts, and each run that no worker has taken up yet."
    ),
    h.table.class("stack", "numbers").children(
      head(h, ["Pool", "Tenants", "Busiest tenant", "Its runs at work"]),
      h.tbody(all.map((p) =>
        h.tr.key(p.id).children(
          Cell(h, "Pool").children(p.id),
          Cell(h, "Tenants").children(p.tenants.toLocaleString()),
          Cell(h, "Busiest tenant").children(p.busiest?.id ?? "–"),
          Cell(h, "Its runs at work").children((p.busiest?.atWork ?? 0).toLocaleString())
        )
      ))
    )
  )

const machines = (h: H, { machines: all }: InstallationNow) =>
  h.section.key("machines").children(
    h.h2("Machines with installed tools"),
    h.table.class("stack", "numbers").children(
      head(h, ["Machine", "Tenants", "Last heard"]),
      h.tbody(all.map((m) =>
        h.tr.key(m.id).children(
          Cell(h, "Machine").children(m.id),
          Cell(h, "Tenants").children(m.tenants.toLocaleString()),
          Cell(h, "Last heard").children(
            when(h, m.heardAt, `machine ${m.id} `),
            m.away && [" ", h.span.key("away").class("badge", "badge-failed").children("away")]
          )
        )
      ))
    )
  )

const moves = (h: H, { moves: all }: InstallationNow) =>
  h.section.key("moves").children(
    h.h2("Tenants being moved"),
    h.table.class("stack").children(
      head(h, ["Tenant", "Where it stands", "Since"]),
      h.tbody(all.map((m) =>
        h.tr.key(m.id).children(
          Cell(h, "Tenant").children(m.id),
          Cell(h, "Where it stands").children(moveStateText(m.state)),
          Cell(h, "Since").children(when(h, m.since, `move ${m.id} `))
        )
      ))
    )
  )

const channels = (h: H, all: NonNullable<InstallationNow["channels"]>) =>
  h.section.key("channels").children(
    h.h2("Chat channels that take no message"),
    h.p.class("muted").children(
      "These tenants have approvals that wait, and their chat channel could not be told. It is tried again, at least every 10 minutes. The API's log says why."
    ),
    h.table.class("stack", "numbers").children(
      head(h, ["Tenant", "Approvals not told of", "The first asked for"]),
      h.tbody(all.map((c) =>
        h.tr.key(c.id).children(
          Cell(h, "Tenant").children(c.id),
          Cell(h, "Approvals not told of").children(c.untold.toLocaleString()),
          Cell(h, "The first asked for").children(when(h, c.since, `channel ${c.id} `))
        )
      ))
    )
  )

/** What all tenants have going and what it came to, for whoever runs the platform: their names, and numbers. */
export const InstallationPage = Html.component({
  name: "InstallationPage",
  props: Schema.Struct({ asked: AskedSchema }),
  /** Whether every tenant is listed, not only the busiest. */
  model: Schema.Struct({ all: Schema.Boolean }),
  message: InstallationMessage,
  queries: {
    now: { query: GetInstallationNow, args: () => ({}) },
    past: { query: GetInstallation, args: ({ props }) => ({ ...props.asked, period: props.asked.period ?? "24h" }) }
  }
}).make({
  init: () => ({ all: false }),
  update: { ShowedAll: ($) => $.evolve({ all: true }) },
  view: (h, model) => {
    const { asked } = h.props
    return h.section(
      PageHeader(
        h,
        "Installation",
        "What all tenants together have going, and what it came to. You see their names and numbers; what their runs are about stays with them."
      ),
      h.h2("Now"),
      AsyncResult.match(h.queries.now, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: n }) =>
          h.div.children(
            now(
              h,
              n.total,
              false,
              Tile(
                h,
                "Events not delivered",
                n.undelivered.toLocaleString(),
                n.undelivered > 0 && "They are tried again every 10 minutes. The API's log says which, and why."
              )
            ),
            tenants(h, n),
            n.channels !== undefined && n.channels.length > 0 && channels(h, n.channels),
            pools(h, n),
            n.machines.length > 0 && machines(h, n),
            n.moves.length > 0 && moves(h, n)
          )
      }),
      h.h2("Over time"),
      times(h, {
        period: asked.period ?? "24h",
        trials: asked.trials === "yes",
        href: (change) => {
          const { period, trials } = { ...asked, ...change }
          return AppRoute.Installation.href({
            search: { ...(period === undefined ? {} : { period }), ...(trials === undefined ? {} : { trials }) }
          })
        }
      }),
      AsyncResult.match(h.queries.past, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: d, waiting }) =>
          h.div.class("dashboard", waiting && "waiting").attr("aria-busy", aria(waiting)).children(
            counting(h, d),
            runsOf(d.total.ends) === 0 && d.total.approvals.asked === 0
              ? EmptyState(
                h,
                "Nothing ran in this time.",
                asked.trials === "yes" ? undefined : "Trials and tests are left out unless you ask for them."
              )
              : [
                totals(h, d),
                h.p.key("outcomes").class("muted").children(`${outcomesText(d.total.ends)}.`),
                charts(h, d),
                h.section.key("by-tenant").children(
                  h.h2("By tenant"),
                  tallies(h, {
                    name: "Tenant",
                    rows: d.tenants,
                    all: model.all,
                    showAll: InstallationMessage.ShowedAll(),
                    called: (id) => id
                  })
                )
              ]
          )
      })
    )
  }
})
