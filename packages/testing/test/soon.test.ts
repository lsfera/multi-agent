import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { soon } from "../src/soon"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it("waits for what stops in time, and passes its failure on", async () => {
  let gone = false
  const stopping = soon(() => new Promise<void>((r) => setTimeout(() => r(void (gone = true)), 1000)))
  await vi.advanceTimersByTimeAsync(1000)
  await stopping
  expect(gone).toBe(true)
  await expect(soon(() => Promise.reject(new Error("no Docker")))).rejects.toThrow("no Docker")
  expect(vi.getTimerCount()).toBe(0)
})

it("leaves what is slow to go to the reaper, whatever becomes of it", async () => {
  const stopping = soon(() => new Promise((_, fail) => setTimeout(() => fail(new Error("too late")), 60_000)))
  await vi.advanceTimersByTimeAsync(4000)
  await stopping
  await vi.advanceTimersByTimeAsync(60_000)
})
