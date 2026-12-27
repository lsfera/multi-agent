import { draftIntegration } from "@agent-platform/control-api"
import { Effect } from "effect"
import { isDeepStrictEqual } from "node:util"
import type { Call } from "./client"

// The integration a demo wants, as the control API takes it: added, left in place, or replacing an outdated one.

type Wanted = { id: string; subscription?: unknown; [field: string]: unknown }
type Saved = { id: string; baseUrl: string; subscription?: unknown; tools: ReadonlyArray<{ name: string }> }

/**
 * Whether the saved one still does for this demo: the same address and key, and every wanted tool as it would be saved
 * today. More tools than that are fine, so that demos sharing an API do not take turns replacing it.
 */
const serves = async (saved: Saved, wanted: Wanted) => {
  const draft = await Effect.runPromise(draftIntegration(wanted))
  // As it comes back over HTTP, where a field that is undefined is absent.
  const { baseUrl, tools } = JSON.parse(JSON.stringify(draft)) as typeof draft
  return saved.baseUrl === baseUrl &&
    isDeepStrictEqual(saved.subscription, wanted.subscription) &&
    tools.every((t) =>
      isDeepStrictEqual(
        saved.tools.find((s) => s.name === t.name),
        t
      )
    )
}

export const setUpIntegration = async (admin: Call, wanted: Wanted) => {
  const { integrations } = await admin<{ integrations: Saved[] }>("/api/integrations")
  const saved = integrations.find((i) => i.id === wanted.id)
  if (saved) {
    if (await serves(saved, wanted)) return "there"
    // Refused when it would take from another agent an operation that this demo does not want. The jobs that read it are
    // admitted anew by their demo's setup.
    await admin(`/api/integrations/${wanted.id}`, wanted, "PUT")
    return "replaced, the saved one was outdated"
  }
  await admin("/api/integrations", wanted)
  return "added"
}
