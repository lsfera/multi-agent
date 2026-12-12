import { useCallback, useEffect, useState } from "react";

/** Loads data and refreshes it every few seconds. Server-sent events replace this later. */
export function usePoll<T>(load: () => Promise<T>, intervalMs = 3000) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const refresh = useCallback(async () => {
    try { setData(await load()); setError(undefined); } catch (e) { setError((e as Error).message); }
  }, [load]);
  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), intervalMs);
    return () => clearInterval(id);
  }, [refresh, intervalMs]);
  return { data, error, refresh };
}
