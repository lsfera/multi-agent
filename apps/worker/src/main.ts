import { Cause, Effect, Exit, Fiber } from "effect"
import { program } from "./program"

// The edge: run the worker, and turn termination signals into interruption so it drains.
const fiber = Effect.runFork(program)
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void Effect.runPromise(Fiber.interrupt(fiber)).then(() => process.exit(0))
  })
}
fiber.addObserver((exit) => {
  if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
    console.error("agent worker failed", Cause.pretty(exit.cause))
    process.exit(1)
  }
})
