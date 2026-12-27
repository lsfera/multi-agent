import type { RunEvent } from "@agent-platform/contracts"

// What a run's record adds up to, for the dashboards (docs/dashboards-plan.md). Counted once, after the run has ended.

/** What a run asked of one model, retries included: each used its tokens. */
export interface ModelUsage {
  readonly provider: string
  readonly model: string
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface RunSums {
  /** When the last thing on record happened. None for a run without a record. */
  readonly lastAt?: string
  readonly usage: ReadonlyArray<ModelUsage>
  /** When each approval was asked for. */
  readonly asked: ReadonlyArray<{ readonly approvalId: string; readonly at: string }>
}

export const sumUp = (events: ReadonlyArray<RunEvent>): RunSums => {
  const usage = new Map<string, ModelUsage>()
  const asked = new Map<string, string>()
  let lastAt: string | undefined
  for (const e of events) {
    if (lastAt === undefined || Date.parse(e.ts) > Date.parse(lastAt)) lastAt = e.ts
    // Asked again by a retry, it is the same approval: the first time counts.
    if (e.kind === "approval" && !asked.has(e.approvalId)) asked.set(e.approvalId, e.ts)
    if (e.kind !== "model") continue
    for (const c of e.calls) {
      const provider = c.provider ?? ""
      const key = JSON.stringify([provider, c.model])
      const so = usage.get(key)
      usage.set(key, {
        provider,
        model: c.model,
        calls: (so?.calls ?? 0) + 1,
        inputTokens: (so?.inputTokens ?? 0) + (c.response?.usage.inputTokens ?? 0),
        outputTokens: (so?.outputTokens ?? 0) + (c.response?.usage.outputTokens ?? 0)
      })
    }
  }
  return {
    ...(lastAt === undefined ? {} : { lastAt }),
    usage: [...usage.values()],
    asked: [...asked].map(([approvalId, at]) => ({ approvalId, at }))
  }
}
