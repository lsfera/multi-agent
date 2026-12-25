import { type ConfigSource, tenantFolder } from "@agent-platform/arc-config"
import { type AgentSpec, decodeSpec } from "@agent-platform/arc-llm"
import { Data, Effect, Option } from "effect"

export class BadSpecs extends Data.TaggedError("BadSpecs")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/**
 * Every `*.spec.json` of the common folder of agents and of the tenant's own. One bad file stops the worker: an agent that
 * silently did not load would look like a job nobody answers. Ids must be unique. None at all is fine: agents can also be
 * made in the console.
 */
export const loadSpecs = (source: ConfigSource, tenant: string) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new BadSpecs({ reason })
    const files: string[] = []
    for (const folder of ["agents", tenantFolder(tenant, "agents")]) {
      const there = yield* source.list(folder).pipe(Effect.mapError((e) => bad(e.message)))
      files.push(...there.filter((f) => f.endsWith(".spec.json")).map((f) => `${folder}/${f}`))
    }
    const specs: AgentSpec[] = []
    for (const file of files) {
      const text = yield* source.read(file).pipe(Effect.mapError((e) => bad(e.message)))
      if (Option.isNone(text)) return yield* Effect.fail(bad(`${file}: listed but not there`))
      const raw = yield* Effect.try({
        try: () => JSON.parse(text.value) as unknown,
        catch: () => bad(`${file}: not JSON`)
      })
      const spec = yield* decodeSpec(raw).pipe(Effect.mapError((e) => bad(`${file}: ${e.reason}`)))
      if (specs.some((s) => s.id === spec.id)) return yield* Effect.fail(bad(`two agents are called ${spec.id}`))
      specs.push(spec)
    }
    return specs
  })
