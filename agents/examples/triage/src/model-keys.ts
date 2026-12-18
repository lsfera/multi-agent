import { type SecretStore } from "@agent-platform/arc-config"
import type { Credential } from "@agent-platform/arc-llm"
import { BrainFailed } from "@agent-platform/arc-runtime"
import { fetchBinding } from "@agent-platform/control-client"
import { Effect } from "effect"

/**
 * The model key for a run: the control API says which secret name applies to the tenant and job, the value is read here
 * from the worker's own secret store. Nothing bound, or a name without a value, stops the run.
 */
export const scopedModelKey =
  (o: {
    apiUrl: string
    ingestToken: string
    defaultProvider: string
    secrets: SecretStore
    fetch?: typeof fetch
  }) =>
  (scope: { tenant: string; jobId?: string | undefined; provider?: string | undefined }) =>
    Effect.gen(function*() {
      const slot = `llm.${scope.provider ?? o.defaultProvider}.apiKey`
      const unreachable = () => new BrainFailed({ cause: "cannot look up the model key", retryable: true })
      const name = yield* fetchBinding(o.apiUrl, o.ingestToken, {
        tenant: scope.tenant,
        jobId: scope.jobId,
        slot
      }, o.fetch).pipe(Effect.mapError(unreachable))
      if (!name) {
        return yield* Effect.fail(new BrainFailed({ cause: `no key is bound for ${slot}`, retryable: false }))
      }
      const [apiKey] = yield* o.secrets.get(name).pipe(Effect.mapError(unreachable))
      if (!apiKey) {
        return yield* Effect.fail(new BrainFailed({ cause: `secret ${name} is not configured`, retryable: false }))
      }
      return { apiKey } satisfies Credential
    })
