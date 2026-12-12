import { serve } from "@hono/node-server";
import { Cause, Config, Effect, Exit, Fiber, Option, Redacted } from "effect";
import { createApp } from "./app.ts";
import { DevAuthenticator, demoUsers } from "./auth.ts";
import { RecordingController, temporalControllerScoped, type RunController } from "./controller.ts";
import { MemoryStore, seedDemo } from "./store.ts";

// DRAFT dev server: in-memory store, dev auth, demo data. Not a production entry point.
// Every resource is acquired in a scope, so SIGTERM/SIGINT releases them in reverse order (HTTP server first,
// then the app runtime, then the Temporal connection).
const main = Effect.scoped(Effect.gen(function* () {
  const port = yield* Config.Number("PORT").pipe(Config.withDefault(8787));
  const authSecret = yield* Config.Redacted("DEV_AUTH_SECRET").pipe(Config.withDefault(Redacted.make("dev-only-secret")));
  const ingestToken = yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")));
  const temporal = yield* Config.option(Config.String("TEMPORAL_ADDRESS"));

  const store = new MemoryStore();
  seedDemo(store);
  const devAuth = new DevAuthenticator(Redacted.value(authSecret), demoUsers);
  const controller: RunController = yield* Option.match(temporal, {
    onNone: () => Effect.succeed<RunController>(new RecordingController()),
    onSome: (address) => temporalControllerScoped(address),
  });

  const app = yield* Effect.acquireRelease(
    Effect.sync(() => createApp({ store, auth: devAuth, devAuth, controller, ingestToken: Redacted.value(ingestToken) })),
    (a) => Effect.promise(() => a.dispose()),
  );
  yield* Effect.promise(() => app.ready()); // a bad policy or config fails here, before we accept traffic

  yield* Effect.acquireRelease(
    Effect.sync(() => serve({ fetch: app.fetch, port })),
    (server) => Effect.callback<void>((resume) => { server.close(() => resume(Effect.void)); }),
  );
  yield* Effect.logInfo(`control api on :${port} (dev auth, in-memory store, ${Option.isSome(temporal) ? "temporal" : "recording controller"})`);
  return yield* Effect.never;
}));

// The edge: run the program, and turn termination signals into fiber interruption so finalizers run.
const fiber = Effect.runFork(main);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void Effect.runPromise(Fiber.interrupt(fiber)).then(() => process.exit(0)); });
}
fiber.addObserver((exit) => { if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) { console.error("control api failed to start", exit.cause); process.exit(1); } });
