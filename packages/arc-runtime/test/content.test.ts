import { ConfigProvider, Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { CaptureContent, CaptureContentFromEnv } from "../src/index"

const read = (env: Record<string, string>) =>
  Effect.gen(function*() {
    return yield* CaptureContent
  }).pipe(
    Effect.provide(CaptureContentFromEnv),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
  )

describe("content capture setting", () => {
  it("is on unless turned off", async () => {
    expect(await Effect.runPromise(read({}))).toBe(true)
    expect(await Effect.runPromise(read({ TELEMETRY_CONTENT: "off" }))).toBe(false)
  })
  it("fails on any other value rather than guessing", async () => {
    await expect(Effect.runPromise(read({ TELEMETRY_CONTENT: "false" }))).rejects.toThrow(/TELEMETRY_CONTENT|on|off/)
  })
})
