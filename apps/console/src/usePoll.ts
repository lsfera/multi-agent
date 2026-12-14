import { useCallback, useEffect, useRef, useState } from "react"
import { subscribe, type Topic } from "./live"

/**
 * Loads data and keeps it fresh. With `topics`, a server-sent change event triggers an immediate reload and polling
 * slows to a safety net (30 s); without, it polls every few seconds as before.
 */
export function usePoll<T>(load: () => Promise<T>, topics?: Topic[], intervalMs = topics ? 30_000 : 3000) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()
  // Each load takes a number; only the newest one still mounted may write, so a slow older answer cannot overwrite it.
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const mine = ++latest.current
    try {
      const next = await load()
      if (mine !== latest.current) return
      setData(next)
      setError(undefined)
    } catch (e) {
      if (mine !== latest.current) return
      setError((e as Error).message)
    }
  }, [load])
  // Leaving (or a new `load`) retires what is still in flight.
  useEffect(() => () => {
    latest.current++
  }, [load])
  const key = topics?.join(",")
  useEffect(() => {
    void refresh()
    const id = setInterval(() => void refresh(), intervalMs)
    const off = key
      ? subscribe((t) => {
        if (key.split(",").includes(t)) void refresh()
      })
      : undefined
    return () => {
      clearInterval(id)
      off?.()
    }
  }, [refresh, intervalMs, key])
  return { data, error, refresh }
}
