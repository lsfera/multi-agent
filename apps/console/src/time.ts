/** How long ago something happened, in the words a person would use; the exact time goes in a tooltip. */
export function ago(iso: string, now: number): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000)
  if (!Number.isFinite(seconds)) return iso
  // A clock a little ahead of the server's reads as now too.
  if (seconds < 45) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return days === 1 ? "yesterday" : `${days} days ago`
  return new Date(iso).toLocaleDateString()
}

/** How long there is until something: "in the next 40 min". Rounded down, so that nobody counts on more than there is. */
export function within(iso: string, now: number): string {
  const minutes = Math.floor((Date.parse(iso) - now) / 60_000)
  if (!Number.isFinite(minutes)) return `by ${iso}`
  if (minutes < 2) return "in the next minute"
  if (minutes < 120) return `in the next ${minutes} min`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `in the next ${hours} h` : `in the next ${Math.floor(hours / 24)} days`
}

/** The moment that long after another, but for one that no calendar has: a page never breaks over it. */
export const after = (iso: string, ms: number) => new Date(Math.min(Date.parse(iso) + ms, 8.64e15)).toISOString()

/** The full local time, for tooltips and where the exact moment matters. */
export const exact = (iso: string) => new Date(iso).toLocaleString()
