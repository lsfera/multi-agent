import { Config, Context, Data, Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

type Wasm = typeof import("@cedar-policy/cedar-wasm/nodejs")
type Call = Parameters<Wasm["isAuthorized"]>[0]

/** What a caller supplies: the policy set and schema are the service's business. */
export type AuthRequest = Omit<Call, "schema" | "policies" | "validateRequest">

/** Cedar could not evaluate (bad request, bad policy, missing files). Callers treat it as deny (fail closed). */
export class CedarError extends Data.TaggedError("CedarError")<{ readonly reason: string; readonly cause?: unknown }> {
  override get message() {
    return this.reason
  }
}

export class Cedar extends Context.Service<Cedar, {
  /** True only for an explicit Cedar "allow". Evaluation problems fail with CedarError, never return true. */
  isAuthorized(req: AuthRequest): Effect.Effect<boolean, CedarError>
}>()("cedar/Cedar") {}

// The wasm module is loaded on first use of the layer, not at import time.
const loadWasm = Effect.try({
  try: () => createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs") as Wasm,
  catch: (cause) => new CedarError({ reason: "cannot load cedar-wasm", cause })
})

const readText = (path: string) => Effect.try({
  try: () => readFileSync(path, "utf8"),
  catch: (cause) => new CedarError({ reason: `cannot read ${path}`, cause })
})

/** Default: the repo's `policy/` folder (this file is packages/cedar/src). Override with POLICY_DIR. */
const defaultPolicyDir = new URL("../../../policy/", import.meta.url).pathname

/** Validates the policy set against the schema; fails with CedarError listing what is wrong. */
export const validate = (wasm: Wasm, schema: string, policies: string): Effect.Effect<void, CedarError> =>
  Effect.suspend(() => {
    const r = wasm.validate({ schema, policies: { staticPolicies: policies } })
    if (r.type === "failure") {
      return Effect.fail(new CedarError({ reason: `cedar validation failed: ${JSON.stringify(r.errors)}` }))
    }
    if (r.validationErrors.length > 0) {
      return Effect.fail(new CedarError({ reason: `cedar validation errors: ${JSON.stringify(r.validationErrors)}` }))
    }
    return Effect.void
  })

/** Cedar accepts two spellings of an entity id. */
const uidText = (uid: Call["principal"]): string => {
  const { type, id } = "__entity" in uid ? uid.__entity : uid
  return `${type}::${id}`
}

let instances = 0

/**
 * Builds the service from policy text. A policy set that does not validate never produces a service.
 * Schema and policies are parsed once (cedar-wasm preparsed state) instead of on every call: about 10x faster
 * per check on the repo policies (1.05 ms to 0.10 ms measured), which matters for list endpoints that check each row.
 */
export const makeCedar = (schema: string, policies: string) => Effect.gen(function*() {
  const wasm = yield* loadWasm
  yield* validate(wasm, schema, policies)
  const id = `cedar-${++instances}` // preparsed state is process-global, so each service gets its own names
  const parsed = [wasm.preparseSchema(id, schema), wasm.preparsePolicySet(id, { staticPolicies: policies })]
  for (const r of parsed) {
    if (r.type === "failure") {
      return yield* Effect.fail(new CedarError({ reason: `cedar parse failed: ${JSON.stringify(r.errors)}` }))
    }
  }
  const policyHash = createHash("sha256").update(schema).update(policies).digest("hex").slice(0, 16)
  return Cedar.of({
    isAuthorized: (req) =>
      Effect.suspend(() => {
        const answer = wasm.statefulIsAuthorized({
          ...req,
          preparsedSchemaName: id,
          preparsedPolicySetId: id,
          validateRequest: true
        })
        if (answer.type === "failure") {
          return Effect.fail(new CedarError({ reason: `cedar error: ${JSON.stringify(answer.errors)}` }))
        }
        const { decision, diagnostics } = answer.response
        // Cedar leaves out a policy it cannot evaluate. Were that a forbid, what is left could allow, so it decides nothing.
        if (diagnostics.errors.length > 0) {
          return Effect.fail(
            new CedarError({ reason: `cedar evaluation errors: ${JSON.stringify(diagnostics.errors)}` })
          )
        }
        return Effect.annotateCurrentSpan({
          "cedar.decision": decision,
          "cedar.determining_policies": diagnostics.reason.join(",")
        }).pipe(Effect.as(decision === "allow"))
      }).pipe(
        Effect.withSpan("cedar.authorize", {
          attributes: {
            "cedar.principal": uidText(req.principal),
            "cedar.action": uidText(req.action),
            "cedar.resource": uidText(req.resource),
            "cedar.approval_granted": String(req.context["approval_granted"] ?? "n/a"),
            "cedar.policy_set_hash": policyHash
          }
        })
      )
  })
})

/** Reads POLICY_DIR (Config) and builds the service; startup fails if files are missing or policies invalid. */
export const CedarLive: Layer.Layer<Cedar, CedarError | Config.ConfigError> = Layer.effect(
  Cedar,
  Effect.gen(function*() {
    const dir = yield* Config.String("POLICY_DIR").pipe(Config.withDefault(defaultPolicyDir))
    const prefix = dir.endsWith("/") ? dir : `${dir}/`
    const schema = yield* readText(`${prefix}schema.cedarschema`)
    const policies = yield* readText(`${prefix}baseline.cedar`)
    return yield* makeCedar(schema, policies)
  })
)
