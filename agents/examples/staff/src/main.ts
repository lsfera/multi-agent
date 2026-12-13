import { Cause, Effect, Exit, Fiber } from "effect"
import { program } from "./program"

// The edge: run the program; SIGINT/SIGTERM interrupt it so the worker drains and resources are released.
const fiber = Effect.runFork(program)
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void Effect.runPromise(Fiber.interrupt(fiber)).then(() => process.exit(0))
  })
}
fiber.addObserver((exit) => {
  if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
    console.error("worker failed:", Cause.pretty(exit.cause))
    process.exit(1)
  }
})
