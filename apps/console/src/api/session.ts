import { AuthConfigSchema, DevLoginSchema, MeSchema, type OidcConfigSchema } from "@agent-platform/contracts"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Command } from "effect/ui"
import { finishLogin, isCallback, startLogin } from "../oidc"
import { Api, ApiFailure, Token } from "./Api"

/**
 * Signing in and out. A token is kept for the browser tab (`Token`); who it belongs to is read from the API, so a
 * token the API no longer takes signs the person out.
 */

type OidcConfig = typeof OidcConfigSchema.Type

/** Where to come back to after signing in with the organization's account, which leaves the console for a while. */
const RETURN_TO = "returnTo"

/** The browser's side of signing in with the organization's account (code flow with PKCE, `oidc.ts`). */
export class Oidc extends Context.Service<Oidc, {
  /** Leaves for the organization's sign-in; `returnTo` is the page asked for, opened again on the way back. */
  readonly start: (config: OidcConfig, returnTo: string) => Effect.Effect<void, ApiFailure>
  /**
   * On the way back: exchanges the code for an ID token, which becomes the person's token, and puts the page asked
   * for back in the address. `None` when this is not the way back.
   */
  readonly finish: Effect.Effect<Option.Option<string>, ApiFailure, Api | Token>
}>()("console/Oidc") {
  static readonly layerBrowser = Layer.succeed(
    Oidc,
    Oidc.of({
      start: (config, returnTo) =>
        Effect.tryPromise({
          try: () => {
            if (returnTo !== "") sessionStorage.setItem(RETURN_TO, returnTo)
            return startLogin(config)
          },
          catch: (e) => new ApiFailure({ status: 0, message: e instanceof Error ? e.message : String(e) })
        }),
      finish: Effect.gen(function*() {
        if (!isCallback()) return Option.none()
        const api = yield* Api
        const token = yield* Token
        const config = yield* api.call("GET", "/auth/config", AuthConfigSchema)
        if (config.mode !== "oidc") {
          return yield* new ApiFailure({ status: 0, message: "OpenID Connect is not configured" })
        }
        const idToken = yield* Effect.tryPromise({
          try: () => finishLogin(config),
          catch: (e) => new ApiFailure({ status: 0, message: e instanceof Error ? e.message : String(e) })
        })
        yield* token.set(Option.some(idToken))
        const back = sessionStorage.getItem(RETURN_TO)
        sessionStorage.removeItem(RETURN_TO)
        if (back !== null && back.startsWith("#/")) history.replaceState(null, "", `/${back}`)
        return Option.some(idToken)
      })
    })
  )
}

/**
 * Who the token belongs to. A token the API refuses is dropped, so the person is asked to sign in again; while the
 * platform does not answer, it is kept.
 */
export class ResumeSession extends Command.Service<ResumeSession>()("console/ResumeSession", {
  success: MeSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* Api
    const token = yield* Token
    return () =>
      api.read("/api/me", MeSchema).pipe(
        Effect.tapError(() => token.set(Option.none()))
      )
  }))
}

/** Signs in as one of the demo accounts the API lists when it runs without OpenID Connect. */
export class SignInAsDevUser extends Command.Service<SignInAsDevUser>()("console/SignInAsDevUser", {
  args: { userId: Schema.String },
  success: MeSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* Api
    const token = yield* Token
    return ({ userId }: { readonly userId: string }) =>
      Effect.gen(function*() {
        const { token: issued } = yield* api.call("POST", "/auth/dev-login", DevLoginSchema, { userId })
        yield* token.set(Option.some(issued))
        return yield* api.call("GET", "/api/me", MeSchema)
      })
  }))
}

/** Leaves for the organization's sign-in. */
export class StartOidcSignIn extends Command.Service<StartOidcSignIn>()("console/StartOidcSignIn", {
  args: {
    clientId: Schema.String,
    authorizationEndpoint: Schema.String,
    tokenEndpoint: Schema.String,
    returnTo: Schema.String
  },
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const oidc = yield* Oidc
    return ({ returnTo, ...config }: OidcConfig & { readonly returnTo: string }) => oidc.start(config, returnTo)
  }))
}

/** Forgets the token. */
export class SignOut extends Command.Service<SignOut>()("console/SignOut") {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const token = yield* Token
    return () => token.set(Option.none())
  }))
}

export const sessionLayer = Layer.mergeAll(
  ResumeSession.layer,
  SignInAsDevUser.layer,
  StartOidcSignIn.layer,
  SignOut.layer
)
