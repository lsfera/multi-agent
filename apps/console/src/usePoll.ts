import { useCallback, useEffect, useState } from "react"
import { subscribe, type Topic } from "./live"

/**
 * Loads data and keeps it fresh. With `topics`, a server-sent change event triggers an immediate reload and polling
 * slows to a safety net (30 s); without, it polls every few seconds as before.
 */
export function usePoll<T>(load: () => Promise<T>, topics?: Topic[], intervalMs = topics ? 30_000 : 3000) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()
  const refresh = useCallback(async () => {
    try {
      setData(await load())
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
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
