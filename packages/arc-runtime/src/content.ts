import { Config, Context, Effect, Layer } from "effect"

// What was actually said and done (prompts, replies, tool arguments and results) goes on spans, so a run can be read
// back and not only followed. It is on by default; TELEMETRY_CONTENT=off leaves only ids and hashes. Audit entries and
// run summaries never carry it.

export const CaptureContent = Context.Reference<boolean>("arc/CaptureContent", { defaultValue: () => true })

/** Reads TELEMETRY_CONTENT. A value other than `on` or `off` fails startup rather than being guessed. */
export const CaptureContentFromEnv = Layer.effect(
  CaptureContent,
  Config.Literals(["on", "off"], "TELEMETRY_CONTENT").pipe(
    Config.withDefault("on" as "on" | "off"),
    Effect.map((v) => v === "on")
  )
)

const MAX_CHARS = 100_000

const text = (v: unknown): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? ""
  return s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}…[truncated ${s.length - MAX_CHARS} chars]` : s
}

/** Puts content on the current span, when capture is on. Keys: `gen_ai.*` for model calls, `arc.content.*` otherwise. */
export const captureContent = (content: Record<string, unknown>): Effect.Effect<void> =>
  Effect.flatMap(CaptureContent, (on) =>
    on
      ? Effect.annotateCurrentSpan(Object.fromEntries(Object.entries(content).map(([k, v]) => [k, text(v)])))
      : Effect.void)
