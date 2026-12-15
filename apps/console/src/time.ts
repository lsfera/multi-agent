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

/** The full local time, for tooltips and where the exact moment matters. */
export const exact = (iso: string) => new Date(iso).toLocaleString()
