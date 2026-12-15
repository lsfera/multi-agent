import { type ReactNode, useEffect, useState } from "react"
import { runHref } from "./route"
import { ago, exact } from "./time"

/** A link to a run's page. */
export const RunLink = ({ id, children }: { id: string; children?: ReactNode }) => (
  <a href={runHref(id)}>{children ?? id}</a>
)

/** Shown until the first answer arrives, so an empty page is never mistaken for "nothing there". */
export const Loading = () => <p className="muted" role="status">Loading…</p>

/** A moment as "3 min ago", with the exact time on hover. */
export const When = ({ iso }: { iso: string }) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return <time dateTime={iso} title={exact(iso)}>{ago(iso, now)}</time>
}

/** What a form still needs before it can be saved, next to its disabled button: a greyed button alone says nothing. */
export const Missing = ({ items }: { items: ReadonlyArray<string | false | undefined> }) => {
  const left = items.filter((x): x is string => typeof x === "string")
  if (left.length === 0) return null
  return <span className="muted">Still needed: {left.join(", ")}.</span>
}

/** How long a destructive button stays armed after its first click. */
const ARMED_MS = 5000

/**
 * A button for something that cannot be undone: the first click arms it, the second does it. It disarms by itself
 * after a few seconds or when focus leaves it, so a forgotten first click never turns a later click into a deletion.
 */
export function ConfirmButton(
  { label, confirm, onConfirm, disabled }: {
    label: string
    confirm: string
    onConfirm: () => Promise<unknown> | void
    disabled?: boolean
  }
) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), ARMED_MS)
    return () => clearTimeout(timer)
  }, [armed])
  const click = async () => {
    if (!armed) return setArmed(true)
    setArmed(false)
    setBusy(true)
    try {
      await onConfirm()
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      type="button"
      className={armed ? "danger" : "danger-quiet"}
      disabled={disabled === true || busy}
      onClick={() => void click()}
      onBlur={() => setArmed(false)}
    >
      {armed ? confirm : label}
    </button>
  )
}
