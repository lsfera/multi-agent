import { useCallback, useEffect } from "react"
import { api } from "../api"
import { usePoll } from "../usePoll"
import { isActive } from "./model"

/**
 * A run's detail, kept current. Changes are announced by the server; a run that is under way is also read every few
 * seconds, so a clock that is running is seen to run.
 */
export function useRun(id: string) {
  const load = useCallback(() => api.run(id), [id])
  const { data, error, refresh } = usePoll(load, ["runs", "approvals"])
  // What was read for another run is not this one's.
  const detail = data?.run.id === id ? data : undefined
  const busy = !detail || isActive(detail.run)
  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => void refresh(), 2000)
    return () => clearInterval(timer)
  }, [busy, refresh])
  return { detail, error, refresh }
}
