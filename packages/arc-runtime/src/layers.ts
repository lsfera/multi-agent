import { Effect, Layer } from "effect";
import { ReportFailed, ToolFailed } from "./errors";
import type { AgentRegistry } from "./registry";
import { Brain, Notifier, NotifierNone, Policy, Registry, Reporter } from "./services";
import type { ApprovalRecord, Args, AuditRecord, RunUpdate, ToolContext } from "./types";

/** Wires the services for one use case. Anything not supplied (the notifier) gets a no-op default. */
export function runtimeLayer(s: {
  registry: AgentRegistry;
  policy: Layer.Layer<Policy>;
  brain: Layer.Layer<Brain>;
  reporter: Layer.Layer<Reporter>;
  notifier?: Layer.Layer<Notifier>;
}) {
  return Layer.mergeAll(Layer.succeed(Registry, s.registry), s.policy, s.brain, s.reporter, s.notifier ?? NotifierNone);
}

/** Adapts promise-based infrastructure (an HTTP client, a store) at the edge. */
export function reporterLayerFromPromises(r: {
  run(u: RunUpdate): Promise<unknown>; audit(e: AuditRecord): Promise<unknown>; approval(a: ApprovalRecord): Promise<unknown>;
}) {
  const wrap = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (cause) => new ReportFailed({ cause }) }).pipe(Effect.asVoid);
  return Layer.succeed(Reporter, {
    run: (u) => wrap(() => r.run(u)), audit: (e) => wrap(() => r.audit(e)), approval: (a) => wrap(() => r.approval(a)),
  });
}

/** Wraps a promise-based domain call as a tool implementation with a typed failure. */
export const toolFromPromise = (tool: string, f: (args: Args, ctx: ToolContext) => Promise<Record<string, unknown>>) =>
  (args: Args, ctx: ToolContext) => Effect.tryPromise({ try: () => f(args, ctx), catch: (cause) => new ToolFailed({ tool, cause }) });
