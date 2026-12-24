import { Effect, Layer } from "effect"
import { ReportFailed, ToolFailed } from "./errors"
import type { AgentRegistry } from "./registry"
import {
  Brain,
  Limits,
  Notifier,
  NotifierNone,
  Peers,
  PeersNone,
  Policy,
  Registry,
  Reporter,
  ServedTenant
} from "./services"
import type { ApprovalRecord, Args, AuditRecord, RunEvent, RunUpdate, ToolContext } from "./types"

/** Wires the services for one use case. Anything not supplied (the notifier) gets a no-op default. */
export function runtimeLayer<
  E1 = never,
  R1 = never,
  E2 = never,
  R2 = never,
  E3 = never,
  R3 = never,
  E4 = never,
  R4 = never,
  E5 = never,
  R5 = never
>(s: {
  /** Whose runs this worker carries out: it refuses any other tenant's. No default: a worker says whose it is. */
  tenant: string
  registry: AgentRegistry
  policy: Layer.Layer<Policy, E1, R1>
  /** Where the tenant's limits come from. No default: a worker says whose limits it enforces. */
  limits: Layer.Layer<Limits, E5, R5>
  brain: Layer.Layer<Brain, E2, R2>
  reporter: Layer.Layer<Reporter, E3, R3>
  notifier?: Layer.Layer<Notifier, E4, R4>
  peers?: Layer.Layer<Peers>
}) {
  return Layer.mergeAll(
    Layer.succeed(Registry, s.registry),
    Layer.succeed(ServedTenant, { id: s.tenant }),
    s.policy,
    s.limits,
    s.brain,
    s.reporter,
    s.notifier ?? NotifierNone,
    s.peers ?? PeersNone
  )
}

/** The same limits for every tenant: for tests and for a worker that serves no platform tenant. */
export const fixedLimits = (cap: number, options: { readonly capped?: boolean } = {}) =>
  Layer.succeed(Limits, { amountCap: () => Effect.succeed({ capped: options.capped ?? true, cap }) })

/** Adapts promise-based infrastructure (an HTTP client, a store) at the edge. */
export function reporterLayerFromPromises(r: {
  run(u: RunUpdate, signal?: AbortSignal): Promise<unknown>
  /** Whether the run may start now. Left out where nothing limits runs: it is reported, and starts. */
  turn?(u: RunUpdate, signal?: AbortSignal): Promise<boolean>
  audit(e: AuditRecord, signal?: AbortSignal): Promise<unknown>
  approval(a: ApprovalRecord, signal?: AbortSignal): Promise<unknown>
  event(e: RunEvent, signal?: AbortSignal): Promise<unknown>
}) {
  // The effect's signal reaches the call, so an interrupted activity cancels its report.
  const asked = <A>(f: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: f, catch: (cause) => new ReportFailed({ cause }) })
  const wrap = <A>(f: (signal: AbortSignal) => Promise<A>) => Effect.asVoid(asked(f))
  return Layer.succeed(Reporter, {
    run: (u) => wrap((s) => r.run(u, s)),
    turn: (u) => r.turn ? asked((s) => r.turn!(u, s)) : Effect.as(wrap((s) => r.run(u, s)), true),
    audit: (e) => wrap((s) => r.audit(e, s)),
    approval: (a) => wrap((s) => r.approval(a, s)),
    event: (e) => wrap((s) => r.event(e, s))
  })
}

/** Wraps a promise-based domain call as a tool implementation with a typed failure. */
export const toolFromPromise =
  (tool: string, f: (args: Args, ctx: ToolContext) => Promise<Record<string, unknown>>) =>
  (args: Args, ctx: ToolContext) =>
    Effect.tryPromise({ try: () => f(args, ctx), catch: (cause) => new ToolFailed({ tool, cause }) })
