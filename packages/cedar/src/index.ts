import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { Config, Context, Data, Effect, Layer } from "effect";

type Wasm = typeof import("@cedar-policy/cedar-wasm/nodejs");
type Call = Parameters<Wasm["isAuthorized"]>[0];

/** What a caller supplies: the policy set and schema are the service's business. */
export type AuthRequest = Omit<Call, "schema" | "policies" | "validateRequest">;

/** Cedar could not evaluate (bad request, bad policy, missing files). Callers treat it as deny (fail closed). */
export class CedarError extends Data.TaggedError("CedarError")<{ readonly reason: string; readonly cause?: unknown }> {
  override get message() { return this.reason; }
}

export class Cedar extends Context.Service<Cedar, {
  /** True only for an explicit Cedar "allow". Evaluation problems fail with CedarError, never return true. */
  isAuthorized(req: AuthRequest): Effect.Effect<boolean, CedarError>;
}>()("cedar/Cedar") {}

// The wasm module is loaded on first use of the layer, not at import time.
const loadWasm = Effect.try({
  try: () => createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs") as Wasm,
  catch: (cause) => new CedarError({ reason: "cannot load cedar-wasm", cause }),
});

const readText = (path: string) => Effect.try({
  try: () => readFileSync(path, "utf8"),
  catch: (cause) => new CedarError({ reason: `cannot read ${path}`, cause }),
});

/** Default: the repo's `policy/` folder (this file is packages/cedar/src). Override with POLICY_DIR. */
const defaultPolicyDir = new URL("../../../policy/", import.meta.url).pathname;

/** Validates the policy set against the schema; fails with CedarError listing what is wrong. */
export const validate = (wasm: Wasm, schema: string, policies: string): Effect.Effect<void, CedarError> =>
  Effect.suspend(() => {
    const r = wasm.validate({ schema, policies: { staticPolicies: policies } });
    if (r.type === "failure") return Effect.fail(new CedarError({ reason: `cedar validation failed: ${JSON.stringify(r.errors)}` }));
    if (r.validationErrors.length > 0) return Effect.fail(new CedarError({ reason: `cedar validation errors: ${JSON.stringify(r.validationErrors)}` }));
    return Effect.void;
  });

/** Builds the service from policy text. A policy set that does not validate never produces a service. */
export const makeCedar = (schema: string, policies: string) => Effect.gen(function* () {
  const wasm = yield* loadWasm;
  yield* validate(wasm, schema, policies);
  return Cedar.of({
    isAuthorized: (req) => Effect.suspend(() => {
      const answer = wasm.isAuthorized({ ...req, schema, policies: { staticPolicies: policies }, validateRequest: true });
      return answer.type === "failure"
        ? Effect.fail(new CedarError({ reason: `cedar error: ${JSON.stringify(answer.errors)}` }))
        : Effect.succeed(answer.response.decision === "allow");
    }),
  });
});

/** Reads POLICY_DIR (Config) and builds the service; startup fails if files are missing or policies invalid. */
export const CedarLive: Layer.Layer<Cedar, CedarError | Config.ConfigError> = Layer.effect(Cedar, Effect.gen(function* () {
  const dir = yield* Config.String("POLICY_DIR").pipe(Config.withDefault(defaultPolicyDir));
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  const schema = yield* readText(`${prefix}schema.cedarschema`);
  const policies = yield* readText(`${prefix}baseline.cedar`);
  return yield* makeCedar(schema, policies);
}));
