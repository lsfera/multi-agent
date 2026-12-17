import { Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { Reactivity } from "effect/reactivity"
import { Component, Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { Api, Token } from "./api/Api"
import { commandsLayer } from "./api/commands"
import { LiveUpdates } from "./api/live"
import { queriesLayer } from "./api/queries"
import { Oidc, sessionLayer } from "./api/session"
import { App } from "./App"
import { AppRoute } from "./routes"
import { ChooseTheme, chosenTheme, showTheme } from "./theme"
import "./styles.css"

// The browser entry: the platform's Layers, and the way back from the organization's sign-in, which has to be
// finished before the Router reads the address.

const Http = Layer.mergeAll(FetchHttpClient.layer, Token.layerSession)
const Session = Layer.provideMerge(Api.layer, Http)

/** Why the organization's sign-in did not finish, if this is the way back from it and it did not. */
const finishSignIn = Effect.gen(function*() {
  const oidc = yield* Oidc
  return yield* oidc.finish.pipe(
    Effect.as(null),
    Effect.catch((e) => Effect.succeed(e.message))
  )
}).pipe(Effect.provide(Layer.provideMerge(Oidc.layerBrowser, Session)))

const Console = (signInError: string | null) =>
  Layer.mergeAll(
    BrowserHost.mount(
      App.pipe(Component.provide(
        Layer.mergeAll(
          queriesLayer,
          commandsLayer,
          ChooseTheme.layer,
          sessionLayer.pipe(Layer.provide(Oidc.layerBrowser))
        )
      )),
      Effect.map(Router.props(AppRoute), ({ route }) => ({
        route,
        resume: sessionStorage.getItem("token") !== null,
        signInError
      })),
      document.getElementById("root")!
    ),
    LiveUpdates
  ).pipe(
    Layer.provide(BrowserRouter.layerHash({ routes: AppRoute })),
    Layer.provide(Layer.mergeAll(Session, Reactivity.layer))
  )

// Before anything is drawn, so that a chosen theme does not flash the other one.
showTheme(chosenTheme())

finishSignIn.pipe(
  Effect.flatMap((signInError) => Layer.launch(Console(signInError))),
  Effect.runFork
)
